import { execFile, spawn } from "node:child_process";
import { access, lstat, readFile, readdir, realpath } from "node:fs/promises";
import { delimiter, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { isSafeRepositoryPath } from "./diff.ts";
import { errorMessage } from "./error-text.ts";
import { buildShellEnvironment } from "./shell-env.ts";

const execFileAsync = promisify(execFile);

const MAX_RESULTS_LIMIT = 200;
const DEFAULT_GREP_LIMIT = 100;
const DEFAULT_FIND_LIMIT = 150;
const MAX_OUTPUT_BYTES = 48 * 1024;
const MAX_FALLBACK_FILE_BYTES = 512 * 1024;
const MAX_LINE_CHARS = 500;
const SEARCH_TIMEOUT_MS = 15_000;
const RG_STDERR_MAX_BYTES = 4 * 1024;
const RG_SIGKILL_GRACE_MS = 500;
const FS_BATCH_CONCURRENCY = 32;
const GREP_READ_CONCURRENCY = 8;
const PATH_COLLATOR = new Intl.Collator();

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

export interface FindOptions {
	pattern?: string;
	path?: string;
	limit?: number;
}

export interface FindResult {
	files: string[];
	truncated: boolean;
}

async function pathExists(targetPath: string): Promise<boolean> {
	try {
		await access(targetPath);
		return true;
	} catch {
		return false;
	}
}

async function findBinary(name: string, pathEnv: string): Promise<string | null> {
	for (const dir of pathEnv.split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, name);
		if (await pathExists(candidate)) return candidate;
	}
	return null;
}

let cachedPath: string | undefined;
let cachedRg: Promise<string | null> | undefined;
let cachedFd: Promise<string | null> | undefined;
let cachedGit: Promise<string | null> | undefined;

function ensureBinaryCache(): string {
	const currentPath = process.env.PATH ?? "";
	if (cachedPath !== currentPath) {
		cachedPath = currentPath;
		cachedRg = undefined;
		cachedFd = undefined;
		cachedGit = undefined;
	}
	return currentPath;
}

async function rgPath(): Promise<string | null> {
	const currentPath = ensureBinaryCache();
	if (cachedRg === undefined) cachedRg = findBinary("rg", currentPath);
	return cachedRg;
}

async function fdPath(): Promise<string | null> {
	const currentPath = ensureBinaryCache();
	if (cachedFd === undefined) {
		cachedFd = (async () =>
			(await findBinary("fd", currentPath)) ?? (await findBinary("fdfind", currentPath)))();
	}
	return cachedFd;
}

async function gitPath(): Promise<string | null> {
	const currentPath = ensureBinaryCache();
	if (cachedGit === undefined) cachedGit = findBinary("git", currentPath);
	return cachedGit;
}

async function resolveSearchRoot(
	repoDir: string,
	subpath?: string,
): Promise<{ rootReal: string; target: string }> {
	const rootReal = await realpath(resolve(repoDir));
	if (!subpath || subpath === "." || subpath === "./") {
		return { rootReal, target: rootReal };
	}
	if (!isSafeRepositoryPath(subpath)) {
		throw new Error(`Unsafe search path: ${subpath}`);
	}
	const joined = resolve(rootReal, subpath);
	if (joined !== rootReal && !joined.startsWith(rootReal + sep)) {
		throw new Error(`Search path escapes repository: ${subpath}`);
	}
	if (!(await pathExists(joined))) {
		throw new Error(`Search path not found: ${subpath}`);
	}
	const targetReal = await realpath(joined);
	if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
		throw new Error(`Search path escapes repository via symlink: ${subpath}`);
	}
	return { rootReal, target: targetReal };
}

function globToRegExp(glob: string): RegExp {
	let out = "^";
	for (let i = 0; i < glob.length; i += 1) {
		const ch = glob[i]!;
		if (ch === "*") {
			if (glob[i + 1] === "*") {
				out += ".*";
				i += 1;
				if (glob[i + 1] === "/") i += 1;
			} else {
				out += "[^/]*";
			}
		} else if (ch === "?") {
			out += "[^/]";
		} else if ("\\^$+?.()|[]{}".includes(ch)) {
			out += `\\${ch}`;
		} else {
			out += ch;
		}
	}
	out += "$";
	return new RegExp(out);
}

export function compileGlobMatcher(glob: string): (relPath: string) => boolean {
	const pattern = glob.includes("/") ? glob : `**/${glob}`;
	const regex = globToRegExp(pattern);
	return (relPath: string) => regex.test(relPath.replace(/\\/g, "/"));
}

async function walkFiles(
	rootReal: string,
	dir: string,
	out: string[],
	maxFiles: number,
): Promise<boolean> {
	let truncated = false;
	const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
		PATH_COLLATOR.compare(a.name, b.name),
	);
	for (const entry of entries) {
		if (entry.name === ".git" || entry.name === "node_modules") continue;
		const full = join(dir, entry.name);
		let kind: {
			isSymbolicLink(): boolean;
			isDirectory(): boolean;
			isFile(): boolean;
		} = entry;
		if (!kind.isSymbolicLink() && !kind.isDirectory() && !kind.isFile()) {
			// Fallback for filesystems where Dirent omits d_type (DT_UNKNOWN).
			try {
				kind = await lstat(full);
			} catch {
				continue;
			}
		}
		if (kind.isSymbolicLink()) continue;
		if (kind.isDirectory()) {
			if (await walkFiles(rootReal, full, out, maxFiles)) {
				truncated = true;
				break;
			}
		} else if (kind.isFile()) {
			if (out.length >= maxFiles) {
				truncated = true;
				break;
			}
			out.push(relative(rootReal, full).replace(/\\/g, "/"));
		}
	}
	return truncated;
}

function clampLimit(raw: number | undefined, fallback: number): number {
	if (raw === undefined || !Number.isFinite(raw)) return fallback;
	return Math.max(1, Math.min(MAX_RESULTS_LIMIT, Math.trunc(raw)));
}

function truncateOutputLine(raw: string): string {
	return raw.length > MAX_LINE_CHARS ? `${raw.slice(0, MAX_LINE_CHARS)}…` : raw;
}

function capOutputLines(lines: string[], limit: number): { output: string; count: number; truncated: boolean } {
	const kept: string[] = [];
	let bytes = 0;
	let truncated = lines.length > limit;
	for (const raw of lines.slice(0, limit)) {
		const line = truncateOutputLine(raw);
		const lineBytes = Buffer.byteLength(line, "utf8") + 1;
		if (bytes + lineBytes > MAX_OUTPUT_BYTES) {
			truncated = true;
			break;
		}
		kept.push(line);
		bytes += lineBytes;
	}
	return { output: kept.join("\n"), count: kept.length, truncated };
}

type RipgrepStreamOutcome =
	| { kind: "ok"; result: GrepResult }
	| { kind: "error"; message: string }
	| { kind: "fallback" };

function runRipgrepStream(
	rg: string,
	args: string[],
	cwd: string,
	limit: number,
	timeoutMs = SEARCH_TIMEOUT_MS,
): Promise<RipgrepStreamOutcome> {
	return new Promise((resolveOutcome) => {
		const child = spawn(rg, args, {
			cwd,
			env: buildShellEnvironment(),
			stdio: ["ignore", "pipe", "pipe"],
		});

		const decoder = new StringDecoder("utf8");
		const kept: string[] = [];
		let outputBytes = 0;
		let truncated = false;
		let pendingLine = "";
		let stoppedEarly = false;
		let timedOut = false;
		let settled = false;

		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;

		let timeoutTimer: NodeJS.Timeout | undefined;
		let killTimer: NodeJS.Timeout | undefined;

		const clearTimers = () => {
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
				timeoutTimer = undefined;
			}
			if (killTimer) {
				clearTimeout(killTimer);
				killTimer = undefined;
			}
		};

		const settle = (outcome: RipgrepStreamOutcome) => {
			if (settled) return;
			settled = true;
			clearTimers();
			resolveOutcome(outcome);
		};

		const terminateChild = () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			try {
				child.kill("SIGTERM");
			} catch {
				// Process may have already exited.
			}
			if (!killTimer) {
				killTimer = setTimeout(() => {
					if (child.exitCode === null && child.signalCode === null) {
						try {
							child.kill("SIGKILL");
						} catch {
							// Process may have already exited.
						}
					}
				}, RG_SIGKILL_GRACE_MS);
				killTimer.unref();
			}
		};

		const stopEarly = () => {
			if (stoppedEarly) return;
			stoppedEarly = true;
			truncated = true;
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
				timeoutTimer = undefined;
			}
			child.stdout.destroy();
			terminateChild();
		};

		const processLine = (raw: string) => {
			if (stoppedEarly || raw === "") return;
			if (kept.length >= limit) {
				stopEarly();
				return;
			}
			const line = truncateOutputLine(raw);
			const lineBytes = Buffer.byteLength(line, "utf8") + 1;
			if (outputBytes + lineBytes > MAX_OUTPUT_BYTES) {
				stopEarly();
				return;
			}
			kept.push(line);
			outputBytes += lineBytes;
		};

		timeoutTimer = setTimeout(() => {
			if (stoppedEarly || settled) return;
			timedOut = true;
			child.stdout.destroy();
			terminateChild();
		}, timeoutMs);
		timeoutTimer.unref();

		child.stdout.on("error", () => {});
		child.stderr.on("error", () => {});

		child.stdout.on("data", (chunk: Buffer) => {
			if (stoppedEarly || timedOut) return;
			pendingLine += decoder.write(chunk);
			let start = 0;
			while (!stoppedEarly) {
				const nl = pendingLine.indexOf("\n", start);
				if (nl === -1) break;
				const raw =
					nl > start && pendingLine[nl - 1] === "\r"
						? pendingLine.slice(start, nl - 1)
						: pendingLine.slice(start, nl);
				start = nl + 1;
				processLine(raw);
			}
			pendingLine = stoppedEarly ? "" : pendingLine.slice(start);
		});

		child.stderr.on("data", (chunk: Buffer) => {
			if (stderrBytes >= RG_STDERR_MAX_BYTES) return;
			const remaining = RG_STDERR_MAX_BYTES - stderrBytes;
			const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			stderrChunks.push(slice);
			stderrBytes += slice.length;
		});

		child.on("error", () => {
			settle({ kind: "fallback" });
		});

		child.on("close", (code) => {
			if (stoppedEarly) {
				settle({
					kind: "ok",
					result: { output: kept.join("\n"), matches: kept.length, truncated: true },
				});
				return;
			}
			if (timedOut) {
				settle({ kind: "fallback" });
				return;
			}
			if (code === 0) {
				pendingLine += decoder.end();
				if (pendingLine !== "") {
					const raw = pendingLine.endsWith("\r") ? pendingLine.slice(0, -1) : pendingLine;
					processLine(raw);
					pendingLine = "";
				}
				settle({
					kind: "ok",
					result: { output: kept.join("\n"), matches: kept.length, truncated },
				});
				return;
			}
			if (code === 1) {
				settle({ kind: "ok", result: { output: "", matches: 0, truncated: false } });
				return;
			}
			// Exit code 2 means invalid regex or search error; surface cleanly.
			const stderrText = Buffer.concat(stderrChunks, stderrBytes).toString("utf8").trim();
			if (code === 2 && stderrText !== "") {
				settle({ kind: "error", message: stderrText.slice(0, 500) });
				return;
			}
			settle({ kind: "fallback" });
		});
	});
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

	// Pure-Node fallback when `rg` is not installed.
	let matcher: RegExp;
	try {
		const source = options.literal
			? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
			: pattern;
		matcher = new RegExp(source, options.ignoreCase ? "i" : "");
	} catch (error) {
		throw new Error(`Invalid regex pattern: ${errorMessage(error)}`);
	}
	const files: string[] = [];
	const targetStat = await lstat(target);
	if (targetStat.isFile()) {
		files.push(relative(rootReal, target).replace(/\\/g, "/"));
	} else {
		await walkFiles(rootReal, target, files, 5_000);
	}
	const globMatcher = options.glob ? compileGlobMatcher(options.glob) : null;
	const candidates = globMatcher ? files.filter(globMatcher) : files;
	const hits: string[] = [];
	let truncated = false;
	for (let i = 0; i < candidates.length && !truncated; i += FS_BATCH_CONCURRENCY) {
		const batch = candidates.slice(i, i + FS_BATCH_CONCURRENCY);
		const remainingBudget = limit + 1 - hits.length;
		const batchEntries = await Promise.all(
			batch.map(async (rel): Promise<{ rel: string; full: string } | null> => {
				const full = join(rootReal, rel);
				try {
					const stats = await lstat(full);
					if (
						stats.isSymbolicLink() ||
						!stats.isFile() ||
						stats.size > MAX_FALLBACK_FILE_BYTES
					) {
						return null;
					}
					return { rel, full };
				} catch {
					return null;
				}
			}),
		);

		let stopAtIndex = batchEntries.length;
		let nextIndex = 0;
		let committedIndex = 0;
		let committedHits = 0;
		const completed: Array<string[] | undefined> = new Array(batchEntries.length);

		const advanceCommitted = () => {
			while (committedIndex < stopAtIndex && completed[committedIndex] !== undefined) {
				committedHits += completed[committedIndex]!.length;
				committedIndex += 1;
				if (committedHits >= remainingBudget) {
					stopAtIndex = committedIndex;
					break;
				}
			}
		};

		const workerCount = Math.min(GREP_READ_CONCURRENCY, batchEntries.length);
		await Promise.all(
			Array.from({ length: workerCount }, async () => {
				while (nextIndex < stopAtIndex) {
					const batchIdx = nextIndex;
					nextIndex += 1;
					const entry = batchEntries[batchIdx];
					if (!entry || batchIdx >= stopAtIndex) {
						completed[batchIdx] = [];
						advanceCommitted();
						continue;
					}
					let content: string;
					try {
						const buf = await readFile(entry.full);
						if (batchIdx >= stopAtIndex || buf.includes(0)) {
							completed[batchIdx] = [];
							advanceCommitted();
							continue;
						}
						content = buf.toString("utf8");
					} catch {
						completed[batchIdx] = [];
						advanceCommitted();
						continue;
					}
					const fileBudget = Math.max(1, remainingBudget - committedHits);
					const fileHits: string[] = [];
					const lines = content.split(/\r?\n/);
					for (let idx = 0; idx < lines.length; idx += 1) {
						const line = lines[idx]!;
						if (matcher.test(line)) {
							fileHits.push(`${entry.rel}:${idx + 1}:${line}`);
							if (fileHits.length >= fileBudget) {
								if (batchIdx + 1 < stopAtIndex) stopAtIndex = batchIdx + 1;
								break;
							}
						}
					}
					completed[batchIdx] = fileHits;
					advanceCommitted();
				}
			}),
		);

		for (let batchIdx = 0; batchIdx < stopAtIndex; batchIdx += 1) {
			const fileHits = completed[batchIdx];
			if (!fileHits) continue;
			for (const hit of fileHits) {
				hits.push(hit);
				if (hits.length > limit) {
					truncated = true;
					break;
				}
			}
			if (truncated) break;
		}
	}
	const capped = capOutputLines(hits, limit);
	return {
		output: capped.output,
		matches: capped.count,
		truncated: truncated || capped.truncated,
	};
}

export function buildFdArgs(options: {
	relTarget: string;
	pattern?: string;
	limit: number;
}): string[] {
	const args = [
		"--hidden",
		"--type",
		"f",
		"--color=never",
		"--exclude",
		".git",
		"--max-results",
		String(options.limit + 1),
		`--search-path=${options.relTarget}`,
	];
	if (options.pattern) {
		if (options.pattern.includes("/")) {
			args.push("--full-path");
		}
		args.push("--glob", "--", options.pattern);
	}
	return args;
}

function isInvalidFdGlobError(error: unknown, pattern: string | undefined): boolean {
	if (!pattern) return false;
	const candidate = error as { code?: unknown; stderr?: unknown };
	if (typeof candidate.code !== "number") return false;
	if (typeof candidate.stderr !== "string") return false;
	return /error parsing glob|unclosed (character class|alternate group)|unopened alternate group/i.test(
		candidate.stderr,
	);
}

async function listGitFiles(
	rootReal: string,
	relTarget: string,
	options?: { pattern?: string; limit?: number },
): Promise<string[] | null> {
	const git = await gitPath();
	if (!git || !(await pathExists(join(rootReal, ".git")))) return null;
	try {
		const { stdout } = await execFileAsync(
			git,
			[
				"-c",
				"core.fsmonitor=false",
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"core.pager=cat",
				"ls-files",
				"--cached",
				"--others",
				"--exclude-standard",
				"-z",
				"--",
				relTarget,
			],
			{
				cwd: rootReal,
				env: {
					...buildShellEnvironment(),
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_TERMINAL_PROMPT: "0",
					GIT_PAGER: "cat",
				},
				timeout: SEARCH_TIMEOUT_MS,
				maxBuffer: 4 * 1024 * 1024,
			},
		);
		const globMatcher = options?.pattern ? compileGlobMatcher(options.pattern) : null;
		const candidates: string[] = [];
		for (const raw of stdout.split("\0")) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			const normalized = trimmed.replace(/\\/g, "/");
			if (normalized === ".git" || normalized.startsWith(".git/")) continue;
			if (globMatcher && !globMatcher(normalized)) continue;
			candidates.push(normalized);
		}
		candidates.sort((a, b) => PATH_COLLATOR.compare(a, b));

		const maxRegularFiles =
			options?.limit !== undefined ? options.limit + 1 : Number.POSITIVE_INFINITY;
		const files: string[] = [];
		for (
			let i = 0;
			i < candidates.length && files.length < maxRegularFiles;
			i += FS_BATCH_CONCURRENCY
		) {
			const batch = candidates.slice(i, i + FS_BATCH_CONCURRENCY);
			const results = await Promise.all(
				batch.map(async (rel) => {
					try {
						const stats = await lstat(join(rootReal, rel));
						return stats.isFile() && !stats.isSymbolicLink() ? rel : null;
					} catch {
						// Deleted tracked file or unreadable path.
						return null;
					}
				}),
			);
			for (const rel of results) {
				if (rel === null) continue;
				files.push(rel);
				if (files.length >= maxRegularFiles) break;
			}
		}
		return files;
	} catch {
		return null;
	}
}

/**
 * Read-only, `.gitignore`-aware repository file finder bounded to `repoDir`.
 * Uses `fd`/`fdfind` when available, then `git ls-files --exclude-standard`
 * inside Git checkouts, falling back to a safe pure-Node walker otherwise.
 */
export async function findRepositoryFiles(repoDir: string, options: FindOptions = {}): Promise<FindResult> {
	const limit = clampLimit(options.limit, DEFAULT_FIND_LIMIT);
	const { rootReal, target } = await resolveSearchRoot(repoDir, options.path);
	const relTarget = relative(rootReal, target) || ".";
	let skipGitFallback = false;
	const fd = await fdPath();
	if (fd) {
		const args = buildFdArgs({
			relTarget,
			...(options.pattern ? { pattern: options.pattern } : {}),
			limit,
		});
		try {
			const { stdout } = await execFileAsync(fd, args, {
				cwd: rootReal,
				env: buildShellEnvironment(),
				timeout: SEARCH_TIMEOUT_MS,
				maxBuffer: 2 * 1024 * 1024,
			});
			const found = stdout
				.split(/\r?\n/)
				.map((line) => line.replace(/^\.\//, "").trim())
				.filter((line) => line !== "")
				.sort((a, b) => a.localeCompare(b));
			const truncated = found.length > limit;
			return { files: found.slice(0, limit), truncated };
		} catch (error) {
			if (isInvalidFdGlobError(error, options.pattern)) {
				skipGitFallback = true;
			}
		}
	}

	if (!skipGitFallback) {
		const gitFiles = await listGitFiles(rootReal, relTarget, {
			...(options.pattern ? { pattern: options.pattern } : {}),
			limit,
		});
		if (gitFiles !== null) {
			return { files: gitFiles.slice(0, limit), truncated: gitFiles.length > limit };
		}
	}

	const all: string[] = [];
	const targetStat = await lstat(target);
	let walkTruncated = false;
	if (targetStat.isFile()) {
		all.push(relative(rootReal, target).replace(/\\/g, "/"));
	} else {
		walkTruncated = await walkFiles(rootReal, target, all, 10_000);
	}
	const globMatcher = options.pattern ? compileGlobMatcher(options.pattern) : null;
	const filtered = globMatcher ? all.filter(globMatcher) : all;
	const truncated = walkTruncated || filtered.length > limit;
	return { files: filtered.slice(0, limit), truncated };
}
