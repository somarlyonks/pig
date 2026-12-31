import { parseDiff, type DiffIndex } from "../diff.ts";
import { MAX_DIFF_PARSE_BYTES } from "../durable/runner-brief.ts";
import { DiffTooLargeError } from "../git.ts";
import type { BriefSandbox } from "./sandbox.ts";

export type ReviewSetupResult =
	| { status: "empty_diff" }
	| { status: "diff_too_large" }
	| { status: "aborted" }
	| { status: "ready"; diffIndex: DiffIndex; sandbox: BriefSandbox | null };

export interface ReviewSetupOptions {
	signal: AbortSignal;
	runDiff: (signal: AbortSignal) => Promise<string>;
	runCheckout: (signal: AbortSignal) => Promise<void>;
	startSandbox?: ((signal: AbortSignal) => Promise<BriefSandbox>) | undefined;
	onSandboxStarted?: ((sandbox: BriefSandbox) => void) | undefined;
	parseDiffFn?: ((diffText: string) => DiffIndex) | undefined;
	maxDiffBytes?: number | undefined;
}

function invokeAsync<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return fn();
	} catch (error) {
		return Promise.reject(error);
	}
}

export async function prepareReviewSetup(options: ReviewSetupOptions): Promise<ReviewSetupResult> {
	const {
		signal,
		runDiff,
		runCheckout,
		startSandbox,
		onSandboxStarted,
		parseDiffFn = parseDiff,
		maxDiffBytes = MAX_DIFF_PARSE_BYTES,
	} = options;

	if (signal.aborted) {
		return { status: "aborted" };
	}

	const setupController = new AbortController();
	const setupSignal = AbortSignal.any([signal, setupController.signal]);

	let firstError: unknown;
	let hasFirstError = false;
	let internalAbort = false;
	const recordFailure = (error: unknown): void => {
		if (!hasFirstError) {
			hasFirstError = true;
			firstError = error;
		}
		setupController.abort(error);
	};

	const settledDiff = invokeAsync(() => runDiff(setupSignal)).then(
		(value) => ({ status: "fulfilled" as const, value }),
		(error: unknown) => {
			if (error instanceof DiffTooLargeError) {
				internalAbort = true;
				setupController.abort();
				return { status: "diff_too_large" as const };
			}
			recordFailure(error);
			return { status: "rejected" as const, reason: error };
		},
	);

	const settledCheckout = invokeAsync(() => runCheckout(setupSignal)).then(
		() => ({ status: "fulfilled" as const }),
		(error: unknown) => {
			if (!internalAbort) {
				recordFailure(error);
			}
			return { status: "rejected" as const, reason: error };
		},
	);

	const abortCheckoutAndReturn = async (
		status: "empty_diff" | "diff_too_large",
	): Promise<ReviewSetupResult> => {
		internalAbort = true;
		setupController.abort();
		await settledCheckout;
		if (signal.aborted) {
			return { status: "aborted" };
		}
		if (hasFirstError) {
			throw firstError;
		}
		return { status };
	};

	const diffOutcome = await settledDiff;
	if (diffOutcome.status === "diff_too_large") {
		return abortCheckoutAndReturn("diff_too_large");
	}
	if (diffOutcome.status === "rejected") {
		await settledCheckout;
		throw hasFirstError ? firstError : diffOutcome.reason;
	}

	const diffText = diffOutcome.value;
	if (!diffText.trim()) {
		return abortCheckoutAndReturn("empty_diff");
	}

	if (Buffer.byteLength(diffText, "utf8") > maxDiffBytes) {
		return abortCheckoutAndReturn("diff_too_large");
	}

	const checkoutOutcome = await settledCheckout;
	if (checkoutOutcome.status === "rejected") {
		throw checkoutOutcome.reason;
	}

	if (signal.aborted) {
		return { status: "aborted" };
	}

	const sandboxPromise: Promise<BriefSandbox | null> = startSandbox
		? invokeAsync(() => startSandbox(setupSignal)).then((started) => {
				onSandboxStarted?.(started);
				return started;
			})
		: Promise.resolve(null);

	let diffIndex: DiffIndex;
	try {
		diffIndex = parseDiffFn(diffText);
	} catch (error) {
		setupController.abort(error);
		await sandboxPromise.catch(() => undefined);
		throw error;
	}

	const sandbox = await sandboxPromise;
	if (signal.aborted) {
		return { status: "aborted" };
	}

	return { status: "ready", diffIndex, sandbox };
}
