import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface SpawnStreamOptions {
	command: string;
	args: string[];
	cwd?: string | undefined;
	env?: NodeJS.ProcessEnv | undefined;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
	maxStderrBytes: number;
	sigkillGraceMs: number;
	onStdoutChunk: (chunk: Buffer, stop: () => void) => void;
	/**
	 * Optional raw stderr chunk callback. When provided, `maxStderrBytes` is
	 * ignored, the caller owns stderr retention/bounding, and `res.stderr`
	 * remains `""`.
	 */
	onStderrChunk?: ((chunk: Buffer, stop: () => void) => void) | undefined;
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
 * Node-only child-process stdout/stderr streamer with bounded stderr capture
 * (or custom `onStderrChunk` callback), early stop, AbortSignal cancellation,
 * timeout, and SIGTERM -> SIGKILL fallback.
 */
export function runSpawnStream(options: SpawnStreamOptions): Promise<SpawnStreamResult> {
	return new Promise<SpawnStreamResult>((resolvePromise) => {
		const child = spawn(options.command, options.args, {
			...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
			...(options.env !== undefined ? { env: options.env } : {}),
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

		child.stdout.on("error", () => {});
		child.stderr.on("error", () => {});

		if (options.signal) {
			if (options.signal.aborted) {
				onAbort();
			} else {
				options.signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		if (
			!aborted &&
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

		const onStderrChunk = options.onStderrChunk;
		child.stderr.on("data", (chunk: Buffer) => {
			if (onStderrChunk) {
				if (stoppedEarly || aborted || timedOut || hasCallbackError) return;
				try {
					onStderrChunk(chunk, stop);
				} catch (error) {
					hasCallbackError = true;
					callbackError = error;
					stop();
				}
				return;
			}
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

export interface SpawnDelimitedStreamOptions
	extends Omit<SpawnStreamOptions, "onStdoutChunk" | "cwd" | "env"> {
	cwd: string;
	env: NodeJS.ProcessEnv;
	delimiter: string;
	trimCarriageReturn?: boolean | undefined;
	onRecord: (record: string, stop: () => void) => void;
}

export function isCleanStreamExit(res: SpawnStreamResult): boolean {
	return (
		!res.stoppedEarly &&
		!res.spawnError &&
		!res.timedOut &&
		!res.aborted &&
		!res.hasCallbackError &&
		res.code === 0
	);
}

/**
 * Wraps `runSpawnStream` with UTF-8 `StringDecoder` framing over a configurable
 * record delimiter (`\n`, `\0`, etc.), optional trailing `\r` trimming, early
 * stop support, and trailing-record flush on clean process exit.
 */
export async function runSpawnDelimitedStream(
	options: SpawnDelimitedStreamOptions,
): Promise<SpawnStreamResult> {
	if (options.delimiter === "") {
		throw new Error("delimiter must be non-empty");
	}
	const decoder = new StringDecoder("utf8");
	let pending = "";
	let stopped = false;

	const emitRecord = (raw: string, stop: () => void): void => {
		const record =
			options.trimCarriageReturn && raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		options.onRecord(record, () => {
			stopped = true;
			stop();
		});
	};

	const res = await runSpawnStream({
		command: options.command,
		args: options.args,
		cwd: options.cwd,
		env: options.env,
		signal: options.signal,
		timeoutMs: options.timeoutMs,
		maxStderrBytes: options.maxStderrBytes,
		sigkillGraceMs: options.sigkillGraceMs,
		onStderrChunk: options.onStderrChunk,
		onStdoutChunk: (chunk, stop) => {
			pending += decoder.write(chunk);
			let start = 0;
			while (!stopped) {
				const idx = pending.indexOf(options.delimiter, start);
				if (idx === -1) break;
				const raw = pending.slice(start, idx);
				start = idx + options.delimiter.length;
				emitRecord(raw, stop);
			}
			pending = stopped ? "" : pending.slice(start);
		},
	});

	if (isCleanStreamExit(res)) {
		pending += decoder.end();
		if (pending !== "") {
			try {
				emitRecord(pending, () => {});
			} catch (error) {
				return { ...res, hasCallbackError: true, callbackError: error };
			}
		}
	}

	return res;
}

