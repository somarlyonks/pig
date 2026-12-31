import { execFile } from "node:child_process";
import { access, lstat, readFile, readdir, realpath } from "node:fs/promises";
import { delimiter, join, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { isWithinRoot } from "./checkout-path.ts";
import { isSafeRepositoryPath } from "./diff.ts";
import { errorMessage } from "./error-text.ts";
import { GIT_READONLY_FLAGS, gitEnvironment } from "./git/exec.ts";
import { buildShellEnvironment } from "./shell-env.ts";
import { runSpawnStream } from "./spawn-stream.ts";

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
const DEFAULT_MAX_WALK_VISITED = 100_000;
const GIT_HEAP_MIN_SLACK = 256;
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
const binaryCache = new Map<string, Promise<string | null>>();

function findCachedBinary(...names: string[]): Promise<string | null> {
	const currentPath = process.env.PATH ?? "";
	if (cachedPath !== currentPath) {
		cachedPath = currentPath;
		binaryCache.clear();
	}
	const key = names[0]!;
	let lookup = binaryCache.get(key);
	if (lookup === undefined) {
		lookup = (async () => {
			for (const name of names) {
				const found = await findBinary(name, currentPath);
				if (found) return found;
			}
			return null;
		})();
		binaryCache.set(key, lookup);
	}
	return lookup;
}

const rgPath = () => findCachedBinary("rg");
const fdPath = () => findCachedBinary("fd", "fdfind");
const gitPath = () => findCachedBinary("git");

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
	if (!isWithinRoot(rootReal, joined, "inclusive")) {
		throw new Error(`Search path escapes repository: ${subpath}`);
	}
	if (!(await pathExists(joined))) {
		throw new Error(`Search path not found: ${subpath}`);
	}
	const targetReal = await realpath(joined);
	if (!isWithinRoot(rootReal, targetReal, "inclusive")) {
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

interface WalkState {
	visited: number;
	truncated: boolean;
}

async function walkFiles(
	rootReal: string,
	dir: string,
	out: string[],
	globMatcher: ((relPath: string) => boolean) | null,
	maxMatches: number,
	maxVisited: number,
	state: WalkState,
): Promise<boolean> {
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
			if (await walkFiles(rootReal, full, out, globMatcher, maxMatches, maxVisited, state)) {
				return true;
			}
		} else if (kind.isFile()) {
			if (state.visited >= maxVisited) {
				state.truncated = true;
				return true;
			}
			state.visited += 1;
			const rel = relative(rootReal, full).replace(/\\/g, "/");
			if (globMatcher && !globMatcher(rel)) continue;
			out.push(rel);
			if (out.length >= maxMatches) {
				return true;
			}
		}
	}
	return false;
}

function clampLimit(raw: number | undefined, fallback: number): number {
	if (raw === undefined || !Number.isFinite(raw)) return fallback;
	return Math.max(1, Math.min(MAX_RESULTS_LIMIT, Math.trunc(raw)));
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

async function collectWalkedFiles(
	rootReal: string,
	target: string,
	maxMatches: number,
	glob?: string,
	maxVisited = DEFAULT_MAX_WALK_VISITED,
): Promise<{ files: string[]; truncated: boolean }> {
	const files: string[] = [];
	const globMatcher = glob ? compileGlobMatcher(glob) : null;
	if ((await lstat(target)).isFile()) {
		const rel = relative(rootReal, target).replace(/\\/g, "/");
		if (!globMatcher || globMatcher(rel)) {
			files.push(rel);
		}
		return { files, truncated: false };
	}
	const state: WalkState = { visited: 0, truncated: false };
	await walkFiles(rootReal, target, files, globMatcher, maxMatches, maxVisited, state);
	return { files, truncated: state.truncated };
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
	const decoder = new StringDecoder("utf8");
	const budget = createGrepOutputBudget(limit);
	let pendingLine = "";
	let stopped = false;

	const processLine = (raw: string, stop?: () => void) => {
		if (stopped || raw === "") return;
		if (!budget.push(raw)) {
			stopped = true;
			stop?.();
		}
	};

	const res = await runSpawnStream({
		command: rg,
		args,
		cwd,
		env: buildShellEnvironment(),
		timeoutMs,
		maxStderrBytes: RG_STDERR_MAX_BYTES,
		sigkillGraceMs: RG_SIGKILL_GRACE_MS,
		onStdoutChunk: (chunk, stop) => {
			pendingLine += decoder.write(chunk);
			let start = 0;
			while (!stopped) {
				const nl = pendingLine.indexOf("\n", start);
				if (nl === -1) break;
				const raw =
					nl > start && pendingLine[nl - 1] === "\r"
						? pendingLine.slice(start, nl - 1)
						: pendingLine.slice(start, nl);
				start = nl + 1;
				processLine(raw, stop);
			}
			pendingLine = stopped ? "" : pendingLine.slice(start);
		},
	});

	if (res.stoppedEarly) {
		return { kind: "ok", result: budget.result(true) };
	}
	if (res.spawnError || res.timedOut) {
		return { kind: "fallback" };
	}
	if (res.code === 0) {
		pendingLine += decoder.end();
		if (pendingLine !== "") {
			processLine(pendingLine.endsWith("\r") ? pendingLine.slice(0, -1) : pendingLine);
		}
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
		let content: string;
		try {
			const full = join(rootReal, rel);
			const stats = await lstat(full);
			if (
				idx >= stopAtIndex ||
				stats.isSymbolicLink() ||
				!stats.isFile() ||
				stats.size > MAX_FALLBACK_FILE_BYTES
			) {
				return [];
			}
			const buf = await readFile(full);
			if (idx >= stopAtIndex || buf.includes(0)) return [];
			content = buf.toString("utf8");
		} catch {
			return [];
		}
		const fileBudget = Math.max(1, limit + 1 - budget.matches);
		const fileHits: string[] = [];
		const lines = content.split(/\r?\n/);
		for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
			const line = lines[lineIdx]!;
			if (matcher.test(line)) {
				fileHits.push(`${rel}:${lineIdx + 1}:${line}`);
				if (fileHits.length >= fileBudget) {
					if (idx + 1 < stopAtIndex) stopAtIndex = idx + 1;
					break;
				}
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

/**
 * Maintains a bounded max-heap of the `capacity` lexicographically smallest
 * paths under `PATH_COLLATOR`, keeping the largest retained path at index 0.
 * Returns `true` if any entry was dropped or replaced due to the capacity bound.
 */
function pushTopKPath(heap: string[], candidate: string, capacity: number): boolean {
	if (heap.length < capacity) {
		heap.push(candidate);
		let idx = heap.length - 1;
		while (idx > 0) {
			const parent = (idx - 1) >> 1;
			if (PATH_COLLATOR.compare(heap[idx]!, heap[parent]!) <= 0) break;
			const tmp = heap[parent]!;
			heap[parent] = heap[idx]!;
			heap[idx] = tmp;
			idx = parent;
		}
		return false;
	}
	if (capacity <= 0 || PATH_COLLATOR.compare(candidate, heap[0]!) >= 0) return true;
	heap[0] = candidate;
	let idx = 0;
	const len = heap.length;
	while (true) {
		const left = idx * 2 + 1;
		if (left >= len) break;
		const right = left + 1;
		let largest = left;
		if (right < len && PATH_COLLATOR.compare(heap[right]!, heap[left]!) > 0) {
			largest = right;
		}
		if (PATH_COLLATOR.compare(heap[largest]!, heap[idx]!) <= 0) break;
		const tmp = heap[idx]!;
		heap[idx] = heap[largest]!;
		heap[largest] = tmp;
		idx = largest;
	}
	return true;
}

async function listGitFiles(
	rootReal: string,
	relTarget: string,
	options?: { pattern?: string; limit?: number },
): Promise<string[] | null> {
	const git = await gitPath();
	if (!git || !(await pathExists(join(rootReal, ".git")))) return null;

	const globMatcher = options?.pattern ? compileGlobMatcher(options.pattern) : null;
	const maxRegularFiles =
		options?.limit !== undefined ? options.limit + 1 : Number.POSITIVE_INFINITY;
	let heapCapacity = Number.isFinite(maxRegularFiles)
		? maxRegularFiles + Math.max(GIT_HEAP_MIN_SLACK, maxRegularFiles)
		: Number.POSITIVE_INFINITY;

	while (true) {
		const candidates: string[] = [];
		const decoder = new StringDecoder("utf8");
		let pending = "";
		let evicted = false;

		const processEntry = (raw: string): void => {
			const trimmed = raw.trim();
			if (!trimmed) return;
			const normalized = trimmed.replace(/\\/g, "/");
			if (normalized === ".git" || normalized.startsWith(".git/")) return;
			if (globMatcher && !globMatcher(normalized)) return;
			if (Number.isFinite(heapCapacity)) {
				if (pushTopKPath(candidates, normalized, heapCapacity)) {
					evicted = true;
				}
			} else {
				candidates.push(normalized);
			}
		};

		const res = await runSpawnStream({
			command: git,
			args: [
				...GIT_READONLY_FLAGS,
				"ls-files",
				"--cached",
				"--others",
				"--exclude-standard",
				"-z",
				"--",
				relTarget,
			],
			cwd: rootReal,
			env: gitEnvironment(undefined),
			timeoutMs: SEARCH_TIMEOUT_MS,
			maxStderrBytes: RG_STDERR_MAX_BYTES,
			sigkillGraceMs: RG_SIGKILL_GRACE_MS,
			onStdoutChunk: (chunk) => {
				pending += decoder.write(chunk);
				let start = 0;
				while (true) {
					const nul = pending.indexOf("\0", start);
					if (nul === -1) break;
					processEntry(pending.slice(start, nul));
					start = nul + 1;
				}
				pending = pending.slice(start);
			},
		});

		if (res.spawnError || res.timedOut || res.aborted || res.hasCallbackError || res.code !== 0) {
			return null;
		}

		pending += decoder.end();
		if (pending !== "") {
			processEntry(pending);
		}

		candidates.sort((a, b) => PATH_COLLATOR.compare(a, b));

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

		if (evicted && files.length < maxRegularFiles) {
			// Rejected symlinks/deleted entries under-filled the bounded heap; retry once unbounded.
			heapCapacity = Number.POSITIVE_INFINITY;
			continue;
		}
		return files;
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

	const { files: filtered, truncated: walkTruncated } = await collectWalkedFiles(
		rootReal,
		target,
		limit + 1,
		options.pattern,
	);
	const truncated = walkTruncated || filtered.length > limit;
	return { files: filtered.slice(0, limit), truncated };
}
