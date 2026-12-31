import { StringDecoder } from "node:string_decoder";
import { isSafeRepositoryPath } from "../diff.ts";
import { streamGitStdout } from "./exec.ts";
import { assertSafeGitRef } from "./safety.ts";

export class DiffTooLargeError extends Error {
	readonly maxBytes: number;
	readonly receivedBytes: number;

	constructor(maxBytes: number, receivedBytes: number) {
		super(`Git diff exceeded maximum size of ${maxBytes} bytes (read ${receivedBytes} bytes)`);
		this.name = "DiffTooLargeError";
		this.maxBytes = maxBytes;
		this.receivedBytes = receivedBytes;
	}
}

const DEFAULT_DIFF_RANGE_MAX_BYTES = 32 * 1024 * 1024;
const MAX_SCOPED_DIFF_CHARS = 48_000;
const DEFAULT_SCOPED_DIFF_LINES = 500;
const MAX_SCOPED_DIFF_LINES = 1_000;

async function diffWithTwoDotFallback<T>(
	commonArgs: string[],
	base: string,
	head: string,
	run: (args: string[], allowFailure: boolean) => Promise<{ code: number; value?: T }>,
	tailArgs: string[] = [],
): Promise<T> {
	const threeDot = await run([...commonArgs, `${base}...${head}`, ...tailArgs], true);
	if (threeDot.code === 0) return threeDot.value!;
	const twoDot = await run([...commonArgs, base, head, ...tailArgs], false);
	return twoDot.value!;
}

export async function diffRange(options: {
	cwd: string;
	base: string;
	head: string;
	maxBytes?: number | undefined;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
}): Promise<string> {
	assertSafeGitRef(options.base);
	assertSafeGitRef(options.head);
	const maxBytes = options.maxBytes ?? DEFAULT_DIFF_RANGE_MAX_BYTES;

	const runDiff = async (
		args: string[],
		allowFailure: boolean,
	): Promise<{ code: number; value?: string }> => {
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		const res = await streamGitStdout(args, {
			cwd: options.cwd,
			signal: options.signal,
			timeoutMs: options.timeoutMs,
			allowFailure,
			onStdoutChunk: (chunk) => {
				totalBytes += chunk.length;
				if (totalBytes > maxBytes) {
					throw new DiffTooLargeError(maxBytes, totalBytes);
				}
				chunks.push(chunk);
			},
		});
		if (res.code !== 0) {
			return { code: res.code };
		}
		return {
			code: 0,
			value: chunks.length > 0 ? Buffer.concat(chunks, totalBytes).toString("utf8") : "",
		};
	};

	return diffWithTwoDotFallback(
		["diff", "--no-color", "--no-ext-diff"],
		options.base,
		options.head,
		runDiff,
	);
}

export interface ScopedDiffOptions {
	cwd: string;
	base: string;
	head: string;
	path?: string | undefined;
	commit?: string | undefined;
	statOnly?: boolean | undefined;
	contextLines?: number | undefined;
	offset?: number | undefined;
	limit?: number | undefined;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
}

export interface ScopedDiffResult {
	output: string;
	totalLines?: number;
	returnedLines: number;
	truncated: boolean;
}

export interface DiffPageWindowOptions {
	offset?: number | undefined;
	limit?: number | undefined;
	maxChars?: number | undefined;
}

export interface DiffPageWindow {
	pushChunk(chunk: Buffer, stop?: () => void): void;
	pushText(text: string, stop?: () => void): void;
	finish(stoppedEarly?: boolean): ScopedDiffResult;
}

export function createDiffPageWindow(options: DiffPageWindowOptions = {}): DiffPageWindow {
	const offset = Math.max(1, Math.floor(options.offset ?? 1));
	const limit = Math.max(
		1,
		Math.min(MAX_SCOPED_DIFF_LINES, Math.floor(options.limit ?? DEFAULT_SCOPED_DIFF_LINES)),
	);
	const maxChars = Math.max(0, Math.floor(options.maxChars ?? MAX_SCOPED_DIFF_CHARS));
	const startIndex = offset - 1;
	const endIndex = startIndex + limit;

	const decoder = new StringDecoder("utf8");
	let sawAnyOutput = false;
	let lineIndex = 0;
	const collectedLines: string[] = [];
	let currentLine = "";
	let currentLineStarted = false;
	let outputChars = 0;
	let exceededCharBudget = false;
	let hasMoreLines = false;

	const beginCurrentLine = (stop?: () => void): boolean => {
		if (currentLineStarted) return true;
		if (collectedLines.length > 0) {
			if (outputChars + 1 > maxChars) {
				exceededCharBudget = true;
				stop?.();
				return false;
			}
			outputChars += 1;
		}
		currentLineStarted = true;
		return true;
	};

	const pushText = (text: string, stop?: () => void): void => {
		if (!text) return;
		sawAnyOutput = true;
		let pos = 0;
		while (pos < text.length) {
			const nl = text.indexOf("\n", pos);
			const segmentEnd = nl === -1 ? text.length : nl;
			const segment = text.slice(pos, segmentEnd);

			if (lineIndex >= startIndex && lineIndex < endIndex) {
				if (!beginCurrentLine(stop)) return;
				const remaining = maxChars - outputChars;
				if (segment.length > remaining) {
					currentLine += segment.slice(0, remaining);
					outputChars = maxChars;
					collectedLines.push(currentLine);
					currentLine = "";
					currentLineStarted = false;
					exceededCharBudget = true;
					stop?.();
					return;
				}
				currentLine += segment;
				outputChars += segment.length;
			}

			if (nl === -1) {
				break;
			}

			if (lineIndex >= startIndex && lineIndex < endIndex) {
				collectedLines.push(currentLine);
				currentLine = "";
				currentLineStarted = false;
			}
			lineIndex += 1;
			pos = nl + 1;

			if (lineIndex >= endIndex) {
				hasMoreLines = true;
				stop?.();
				return;
			}
		}
	};

	return {
		pushText,
		pushChunk(chunk: Buffer, stop?: () => void): void {
			pushText(decoder.write(chunk), stop);
		},
		finish(stoppedEarly = false): ScopedDiffResult {
			if (!stoppedEarly) {
				const tail = decoder.end();
				if (tail) {
					pushText(tail);
				}
			}

			if (!sawAnyOutput) {
				return { output: "", totalLines: 0, returnedLines: 0, truncated: false };
			}

			let totalLines: number | undefined;
			if (!stoppedEarly) {
				if (
					!exceededCharBudget &&
					!hasMoreLines &&
					lineIndex >= startIndex &&
					lineIndex < endIndex &&
					beginCurrentLine()
				) {
					collectedLines.push(currentLine);
				}
				totalLines = lineIndex + 1;
			}

			const truncated =
				exceededCharBudget ||
				hasMoreLines ||
				stoppedEarly ||
				(totalLines !== undefined && startIndex + collectedLines.length < totalLines);

			return {
				output: collectedLines.join("\n"),
				...(totalLines !== undefined ? { totalLines } : {}),
				returnedLines: collectedLines.length,
				truncated,
			};
		},
	};
}

/**
 * Read-only, shell-free Git diff/show query for review agents. Never executes
 * hooks, external diff drivers, or repository code.
 */
export async function diffScoped(options: ScopedDiffOptions): Promise<ScopedDiffResult> {
	assertSafeGitRef(options.base);
	assertSafeGitRef(options.head);
	const cleanedPath = options.path?.trim().replace(/^\.\//, "") || undefined;
	if (cleanedPath !== undefined && !isSafeRepositoryPath(cleanedPath)) {
		throw new Error(`Unsafe repository path: ${options.path}`);
	}
	const commit = options.commit?.trim() || undefined;
	if (commit !== undefined) {
		assertSafeGitRef(commit);
	}
	const contextLines =
		options.contextLines === undefined
			? 3
			: Math.max(0, Math.min(20, Math.floor(options.contextLines)));

	const runScoped = async (
		args: string[],
		allowFailure: boolean,
	): Promise<{ code: number; value?: ScopedDiffResult }> => {
		const page = createDiffPageWindow({ offset: options.offset, limit: options.limit });
		const res = await streamGitStdout(args, {
			cwd: options.cwd,
			signal: options.signal,
			timeoutMs: options.timeoutMs,
			allowFailure,
			onStdoutChunk: (chunk, stop) => {
				page.pushChunk(chunk, stop);
			},
		});

		if (res.code !== 0) {
			return { code: res.code };
		}

		return {
			code: 0,
			value: page.finish(res.stoppedEarly),
		};
	};

	if (commit) {
		const args = [
			"show",
			"--no-color",
			"--no-ext-diff",
			"--format=medium",
			...(options.statOnly ? ["--stat"] : [`-U${contextLines}`, "--patch"]),
			commit,
			...(cleanedPath ? ["--", cleanedPath] : []),
		];
		const res = await runScoped(args, false);
		return res.value!;
	}

	const commonArgs = [
		"diff",
		"--no-color",
		"--no-ext-diff",
		...(options.statOnly ? ["--stat"] : [`-U${contextLines}`]),
	];
	const pathArgs = cleanedPath ? ["--", cleanedPath] : [];
	return diffWithTwoDotFallback(commonArgs, options.base, options.head, runScoped, pathArgs);
}
