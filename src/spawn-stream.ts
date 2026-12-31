import { spawn } from "node:child_process";

export interface SpawnStreamOptions {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
	maxStderrBytes: number;
	sigkillGraceMs: number;
	onStdoutChunk: (chunk: Buffer, stop: () => void) => void;
}

export interface SpawnStreamResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	stderr: string;
	stoppedEarly: boolean;
	timedOut: boolean;
	aborted: boolean;
	spawnError: Error | null;
	hasCallbackError: boolean;
	callbackError: unknown;
}

/**
 * Node-only child-process stdout streamer with bounded stderr capture, early
 * stop, AbortSignal cancellation, timeout, and SIGTERM -> SIGKILL fallback.
 */
export function runSpawnStream(options: SpawnStreamOptions): Promise<SpawnStreamResult> {
	return new Promise<SpawnStreamResult>((resolvePromise) => {
		const child = spawn(options.command, options.args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;
		let settled = false;
		let stoppedEarly = false;
		let timedOut = false;
		let aborted = false;
		let callbackError: unknown = undefined;
		let hasCallbackError = false;
		let killFallbackTimer: ReturnType<typeof setTimeout> | null = null;
		let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

		const clearTimeoutTimer = (): void => {
			if (timeoutTimer !== null) {
				clearTimeout(timeoutTimer);
				timeoutTimer = null;
			}
		};

		const terminateChild = (): void => {
			if (!child.stdout.destroyed) child.stdout.destroy();
			if (!child.stderr.destroyed) child.stderr.destroy();
			if (child.exitCode === null && child.signalCode === null) {
				try {
					child.kill("SIGTERM");
				} catch {
					// Ignore races where the child exited right before kill.
				}
				if (killFallbackTimer === null) {
					killFallbackTimer = setTimeout(() => {
						if (child.exitCode === null && child.signalCode === null) {
							try {
								child.kill("SIGKILL");
							} catch {
								// Ignore if already exited.
							}
						}
					}, options.sigkillGraceMs);
					killFallbackTimer.unref();
				}
			}
		};

		const cleanup = (): void => {
			clearTimeoutTimer();
			if (killFallbackTimer !== null) {
				clearTimeout(killFallbackTimer);
				killFallbackTimer = null;
			}
			options.signal?.removeEventListener("abort", onAbort);
		};

		const stop = (): void => {
			if (stoppedEarly) return;
			stoppedEarly = true;
			clearTimeoutTimer();
			terminateChild();
		};

		const onAbort = (): void => {
			if (settled || stoppedEarly || aborted) return;
			aborted = true;
			terminateChild();
		};

		if (options.signal) {
			options.signal.addEventListener("abort", onAbort, { once: true });
		}

		if (
			options.timeoutMs !== undefined &&
			options.timeoutMs > 0 &&
			Number.isFinite(options.timeoutMs)
		) {
			timeoutTimer = setTimeout(() => {
				if (settled || stoppedEarly || aborted || timedOut) return;
				timedOut = true;
				terminateChild();
			}, options.timeoutMs);
			timeoutTimer.unref();
		}

		child.stdout.on("error", () => {});
		child.stderr.on("error", () => {});

		child.stdout.on("data", (chunk: Buffer) => {
			if (stoppedEarly || aborted || timedOut || hasCallbackError) return;
			try {
				options.onStdoutChunk(chunk, stop);
			} catch (error) {
				hasCallbackError = true;
				callbackError = error;
				stop();
			}
		});

		child.stderr.on("data", (chunk: Buffer) => {
			if (stoppedEarly || stderrBytes >= options.maxStderrBytes) return;
			const remaining = options.maxStderrBytes - stderrBytes;
			const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			stderrChunks.push(slice);
			stderrBytes += slice.length;
		});

		const finish = (
			code: number | null,
			signal: NodeJS.Signals | null,
			spawnError: Error | null,
		): void => {
			if (settled) return;
			settled = true;
			cleanup();
			resolvePromise({
				code,
				signal,
				stderr:
					stderrChunks.length > 0 ? Buffer.concat(stderrChunks, stderrBytes).toString("utf8") : "",
				stoppedEarly,
				timedOut,
				aborted,
				spawnError,
				hasCallbackError,
				callbackError,
			});
		};

		child.on("error", (error) => finish(null, null, error));
		child.on("close", (code, signal) => finish(code, signal, null));
	});
}
