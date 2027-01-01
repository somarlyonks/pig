import {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIUserAbortError,
} from "./errors.ts";

export interface RequestSignal {
	readonly signal: AbortSignal;
	readonly callerSignal: AbortSignal | undefined;
	readonly timedOut: boolean;
	cancel(): void;
	runFetch<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

function normalizeTimeoutMs(timeoutMs: number | undefined): number | undefined {
	if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
		return timeoutMs;
	}
	return undefined;
}

export function classifyRequestError(
	requestSignal: Pick<RequestSignal, "callerSignal" | "timedOut">,
	error: unknown,
	phase: "fetch" | "read",
): unknown {
	if (requestSignal.callerSignal?.aborted) {
		return new APIUserAbortError({
			cause: requestSignal.callerSignal.reason ?? error,
		});
	}
	if (requestSignal.timedOut) {
		return new APIConnectionTimeoutError({ cause: error });
	}
	if (phase === "fetch") {
		return new APIConnectionError({ cause: error });
	}
	return error;
}

export function createRequestSignal(
	callerSignal: AbortSignal | undefined,
	timeoutMs: number | undefined,
): RequestSignal {
	const timeoutController = new AbortController();
	const cancelController = new AbortController();
	const signals: AbortSignal[] = [timeoutController.signal, cancelController.signal];
	if (callerSignal) {
		signals.push(callerSignal);
	}
	const signal = AbortSignal.any(signals);
	const effectiveTimeout = normalizeTimeoutMs(timeoutMs);

	const requestSignal: RequestSignal = {
		signal,
		callerSignal,
		get timedOut() {
			return timeoutController.signal.aborted;
		},
		cancel() {
			if (!cancelController.signal.aborted) {
				cancelController.abort();
			}
		},
		async runFetch<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
			let timeoutId: ReturnType<typeof setTimeout> | undefined;
			if (effectiveTimeout !== undefined) {
				timeoutId = setTimeout(() => {
					if (!timeoutController.signal.aborted) {
						timeoutController.abort(
							new Error(`Request timed out after ${effectiveTimeout}ms`),
						);
					}
				}, effectiveTimeout);
			}
			try {
				return await fn(signal);
			} catch (error) {
				throw classifyRequestError(requestSignal, error, "fetch");
			} finally {
				if (timeoutId !== undefined) {
					clearTimeout(timeoutId);
				}
			}
		},
	};

	return requestSignal;
}
