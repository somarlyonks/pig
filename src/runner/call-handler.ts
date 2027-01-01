import type { RunnerBriefRequest } from "../durable/runner-brief.ts";
import { errorMessage } from "../error-text.ts";
import type { Logger } from "../logger.ts";
import { sleep as sleepAbortable } from "../sleep.ts";
import {
	RunnerBriefRuntime,
	type RunnerBriefExecutorHandle,
} from "./brief-runtime.ts";

export interface RunnerCall {
	id: string;
	repo: string;
	operation: string;
	args: Record<string, unknown>;
}

export const COMPLETE_RETRY_MS = 120_000;

/**
 * Reports a finished call. The operation already ran, so retrying the operation
 * is never an option; only the report is retried, for as long as PiG is still
 * willing to accept it.
 */
export async function reportCompletion(
	post: () => Promise<unknown>,
	retryForMs = COMPLETE_RETRY_MS,
	signal?: AbortSignal,
): Promise<boolean> {
	const deadline = Date.now() + retryForMs;
	for (let delay = 250; ; delay = Math.min(2_000, delay * 2)) {
		if (signal?.aborted) return false;
		try {
			await post();
			return true;
		} catch {
			if (signal?.aborted || Date.now() + delay >= deadline) return false;
			await sleepAbortable(delay, signal);
			if (signal?.aborted) return false;
		}
	}
}

export interface BriefRuntimeOwnerOptions {
	workspaceRoot: string;
	pigUrl: string;
	token: string;
	logger: Logger;
	remoteUrlForRepo?: (repo: string) => string;
	briefRuntime?: RunnerBriefExecutorHandle;
	openRuntime?: typeof RunnerBriefRuntime.open;
}

/**
 * Owns the lazy lifecycle of a session's `RunnerBriefRuntime`. A pre-opened
 * runtime passed in via `briefRuntime` is borrowed and never closed here.
 */
export class BriefRuntimeOwner {
	private readonly options: BriefRuntimeOwnerOptions;
	private runtime: RunnerBriefExecutorHandle | null = null;
	private opening: Promise<RunnerBriefExecutorHandle> | null = null;
	private closing: Promise<void> | null = null;
	private closed = false;

	constructor(options: BriefRuntimeOwnerOptions) {
		this.options = options;
	}

	async get(): Promise<RunnerBriefExecutorHandle> {
		if (this.options.briefRuntime) return this.options.briefRuntime;
		if (this.runtime) return this.runtime;
		if (!this.opening) {
			const openRuntime = this.options.openRuntime ?? RunnerBriefRuntime.open;
			this.opening = openRuntime({
				workspaceRoot: this.options.workspaceRoot,
				pigUrl: this.options.pigUrl,
				token: this.options.token,
				logger: this.options.logger,
				...(this.options.remoteUrlForRepo
					? { remoteUrlForRepo: this.options.remoteUrlForRepo }
					: {}),
			})
				.then((runtime) => {
					if (this.closed) {
						void runtime.close().catch(() => undefined);
						throw new Error("Brief runtime owner is closed");
					}
					this.runtime = runtime;
					return runtime;
				})
				.catch((error) => {
					this.opening = null;
					throw error;
				});
		}
		return this.opening;
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;
		this.closed = true;
		const runtime = this.runtime;
		this.runtime = null;
		this.opening = null;
		if (!runtime) return Promise.resolve();
		this.closing = runtime.close().catch(() => undefined);
		return this.closing;
	}
}

export async function executeCall(
	call: RunnerCall,
	getBriefRuntime: () => Promise<RunnerBriefExecutorHandle>,
): Promise<unknown> {
	if (call.operation === "run-brief") {
		const runtime = await getBriefRuntime();
		return runtime.runBrief(call.args as unknown as RunnerBriefRequest);
	}
	if (call.operation === "cancel-brief") {
		const runtime = await getBriefRuntime();
		const briefId = typeof call.args.briefId === "string" ? call.args.briefId : "";
		if (!briefId) throw new Error("briefId is required");
		return runtime.cancelBrief(briefId);
	}
	throw new Error(`Unsupported runner operation: ${call.operation}`);
}

export interface CallHandlerOptions {
	baseUrl: string;
	token: string;
	logger: Logger;
	signal: AbortSignal;
	fetchImpl: typeof fetch;
	getBriefRuntime: () => Promise<RunnerBriefExecutorHandle>;
	retryForMs?: number;
}

export function createCallHandler(
	options: CallHandlerOptions,
): (call: RunnerCall) => Promise<void> {
	const postHeaders = {
		authorization: `Bearer ${options.token}`,
		"content-type": "application/json",
	};
	const retryForMs = options.retryForMs ?? COMPLETE_RETRY_MS;

	return async (call: RunnerCall): Promise<void> => {
		let result: unknown = null;
		let error: string | null = null;
		try {
			result = await executeCall(call, options.getBriefRuntime);
		} catch (caught) {
			error = errorMessage(caught);
			options.logger.warn("Runner operation failed", {
				repo: call.repo,
				operation: call.operation,
				error,
			});
		}
		const reported = await reportCompletion(
			async () => {
				const completeUrl = `${options.baseUrl}/api/runner/complete?repo=${encodeURIComponent(call.repo)}`;
				const response = await options.fetchImpl(completeUrl, {
					method: "POST",
					headers: postHeaders,
					body: JSON.stringify({ repo: call.repo, callId: call.id, result, error }),
					signal: options.signal,
				});
				if (!response.ok) throw new Error(`complete failed: ${response.status}`);
			},
			retryForMs,
			options.signal,
		);
		if (!reported) {
			// The work is done but PiG never learned the outcome. Re-running it
			// would repeat a commit or a push, so stop and let the attempt time out.
			options.logger.error("Could not report a finished runner call", {
				repo: call.repo,
				callId: call.id,
				operation: call.operation,
			});
		}
	};
}
