import { lstat, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { errorMessage } from "../error-text.ts";
import { buildShellEnvironment } from "../shell-env.ts";
import { runSpawnDelimitedStream } from "../spawn-stream.ts";
import {
	SEARCH_SIGKILL_GRACE_MS,
	SEARCH_STDERR_MAX_BYTES,
	SEARCH_TIMEOUT_MS,
	rgPath,
} from "./binaries.ts";
import { clampLimit, collectWalkedFiles, resolveSearchRoot } from "./walk.ts";

const DEFAULT_GREP_LIMIT = 100;
const MAX_OUTPUT_BYTES = 48 * 1024;
const MAX_FALLBACK_FILE_BYTES = 512 * 1024;
const MAX_LINE_CHARS = 500;
const GREP_READ_CONCURRENCY = 8;

export interface GrepOptions {
	pattern: string;
	path?: string;
	glob?: string;
	ignoreCase?: boolean;
	literal?: boolean;
	limit?: number;
}

export interface GrepResult {
	output: string;
	matches: number;
	truncated: boolean;
}

function truncateOutputLine(raw: string): string {
	return raw.length > MAX_LINE_CHARS ? `${raw.slice(0, MAX_LINE_CHARS)}…` : raw;
}

function createGrepOutputBudget(limit: number) {
	const kept: string[] = [];
	let bytes = 0;
	let truncated = false;
	return {
		get matches() {
			return kept.length;
		},
		push(raw: string): boolean {
			if (raw === "") return true;
			if (kept.length >= limit) {
				truncated = true;
				return false;
			}
			const line = truncateOutputLine(raw);
			const lineBytes = Buffer.byteLength(line, "utf8") + 1;
			if (bytes + lineBytes > MAX_OUTPUT_BYTES) {
				truncated = true;
				return false;
			}
			kept.push(line);
			bytes += lineBytes;
			return true;
		},
		result(forceTruncated = false): GrepResult {
			return {
				output: kept.join("\n"),
				matches: kept.length,
				truncated: forceTruncated || truncated,
			};
		},
	};
}

type RipgrepStreamOutcome =
	| { kind: "ok"; result: GrepResult }
	| { kind: "error"; message: string }
	| { kind: "fallback" };

async function runRipgrepStream(
	rg: string,
	args: string[],
	cwd: string,
	limit: number,
	timeoutMs = SEARCH_TIMEOUT_MS,
): Promise<RipgrepStreamOutcome> {
	const budget = createGrepOutputBudget(limit);

	const res = await runSpawnDelimitedStream({
		command: rg,
		args,
		cwd,
		env: buildShellEnvironment(),
		timeoutMs,
		maxStderrBytes: SEARCH_STDERR_MAX_BYTES,
		sigkillGraceMs: SEARCH_SIGKILL_GRACE_MS,
		delimiter: "\n",
		trimCarriageReturn: true,
		onRecord: (raw, stop) => {
			if (raw !== "" && !budget.push(raw)) {
				stop();
			}
		},
	});

	if (res.stoppedEarly) {
		return { kind: "ok", result: budget.result(true) };
	}
	if (res.spawnError || res.timedOut) {
		return { kind: "fallback" };
	}
	if (res.code === 0) {
		return { kind: "ok", result: budget.result() };
	}
	if (res.code === 1) {
		return { kind: "ok", result: { output: "", matches: 0, truncated: false } };
	}
	// Exit code 2 means invalid regex or search error; surface cleanly.
	const stderrText = res.stderr.trim();
	if (res.code === 2 && stderrText !== "") {
		return { kind: "error", message: stderrText.slice(0, 500) };
	}
	return { kind: "fallback" };
}

async function readTextFileForGrep(
	fullPath: string,
	shouldStop: () => boolean,
): Promise<string | null> {
	try {
		const stats = await lstat(fullPath);
		if (
			shouldStop() ||
			stats.isSymbolicLink() ||
			!stats.isFile() ||
			stats.size > MAX_FALLBACK_FILE_BYTES
		) {
			return null;
		}
		const buf = await readFile(fullPath);
		if (shouldStop() || buf.includes(0)) return null;
		return buf.toString("utf8");
	} catch {
		return null;
	}
}

async function runFallbackGrep(
	rootReal: string,
	target: string,
	options: GrepOptions,
	limit: number,
): Promise<GrepResult> {
	let matcher: RegExp;
	try {
		const source = options.literal
			? options.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
			: options.pattern;
		matcher = new RegExp(source, options.ignoreCase ? "i" : "");
	} catch (error) {
		throw new Error(`Invalid regex pattern: ${errorMessage(error)}`);
	}

	const { files: candidates } = await collectWalkedFiles(rootReal, target, 5_000, options.glob);
	const budget = createGrepOutputBudget(limit);
	let stopAtIndex = candidates.length;
	let nextIndex = 0;
	let committedIndex = 0;
	const completed = new Map<number, string[]>();

	const advanceCommitted = () => {
		while (committedIndex < stopAtIndex) {
			const fileHits = completed.get(committedIndex);
			if (fileHits === undefined) break;
			completed.delete(committedIndex);
			committedIndex += 1;
			for (const hit of fileHits) {
				if (!budget.push(hit)) {
					stopAtIndex = committedIndex;
					return;
				}
			}
		}
	};

	const scanFile = async (idx: number, rel: string | undefined): Promise<string[]> => {
		if (!rel || idx >= stopAtIndex) return [];
		const content = await readTextFileForGrep(join(rootReal, rel), () => idx >= stopAtIndex);
		if (content === null || idx >= stopAtIndex) return [];
		const fileBudget = Math.max(1, limit + 1 - budget.matches);
		const fileHits: string[] = [];
		const lines = content.split(/\r?\n/);
		for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
			const line = lines[lineIdx]!;
			if (!matcher.test(line)) continue;
			fileHits.push(`${rel}:${lineIdx + 1}:${line}`);
			if (fileHits.length >= fileBudget) {
				stopAtIndex = Math.min(stopAtIndex, idx + 1);
				break;
			}
		}
		return fileHits;
	};

	const workerCount = Math.min(GREP_READ_CONCURRENCY, candidates.length);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (nextIndex < stopAtIndex) {
				const idx = nextIndex;
				nextIndex += 1;
				completed.set(idx, await scanFile(idx, candidates[idx]));
				advanceCommitted();
			}
		}),
	);
	return budget.result();
}

/**
 * Read-only, `.gitignore`-aware repository grep bounded to `repoDir`.
 * Uses `rg` when available and falls back to a safe pure-Node walker.
 */
export async function grepRepository(repoDir: string, options: GrepOptions): Promise<GrepResult> {
	const pattern = options.pattern;
	if (typeof pattern !== "string" || pattern === "") {
		throw new Error("grep pattern must be a non-empty string");
	}
	const limit = clampLimit(options.limit, DEFAULT_GREP_LIMIT);
	const { rootReal, target } = await resolveSearchRoot(repoDir, options.path);
	const rg = await rgPath();
	if (rg) {
		const args = [
			"--hidden",
			"--no-heading",
			"--line-number",
			"--color=never",
			"--glob=!.git/**",
			"--max-filesize=512K",
			`--max-count=${limit + 1}`,
		];
		if (options.ignoreCase) args.push("--ignore-case");
		if (options.literal) args.push("--fixed-strings");
		if (options.glob) args.push("--glob", options.glob);
		args.push("--", pattern, relative(rootReal, target) || ".");
		const outcome = await runRipgrepStream(rg, args, rootReal, limit);
		if (outcome.kind === "ok") return outcome.result;
		if (outcome.kind === "error") throw new Error(outcome.message);
	}

	return runFallbackGrep(rootReal, target, options, limit);
}
