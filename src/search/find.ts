import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { GIT_READONLY_FLAGS, gitEnvironment } from "../git/exec.ts";
import { buildShellEnvironment } from "../shell-env.ts";
import { isCleanStreamExit, runSpawnDelimitedStream } from "../spawn-stream.ts";
import {
	SEARCH_SIGKILL_GRACE_MS, SEARCH_STDERR_MAX_BYTES, SEARCH_TIMEOUT_MS,
	fdPath, gitPath, pathExists,
} from "./binaries.ts";
import {
	PATH_COLLATOR, clampLimit, collectWalkedFiles, compileGlobMatcher, resolveSearchRoot,
} from "./walk.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_FIND_LIMIT = 150;
const FS_BATCH_CONCURRENCY = 32;
const GIT_HEAP_MIN_SLACK = 256;

export interface FindOptions {
	pattern?: string;
	path?: string;
	limit?: number;
}

export interface FindResult {
	files: string[];
	truncated: boolean;
}

export function buildFdArgs(options: {
	relTarget: string;
	pattern?: string;
	limit: number;
}): string[] {
	const args = [
		"--hidden",
		"--type", "f",
		"--color=never",
		"--exclude", ".git",
		"--max-results", String(options.limit + 1),
		`--search-path=${options.relTarget}`,
	];
	if (options.pattern) {
		if (options.pattern.includes("/")) args.push("--full-path");
		args.push("--glob", "--", options.pattern);
	}
	return args;
}

function isInvalidFdGlobError(error: unknown, pattern: string | undefined): boolean {
	if (!pattern) return false;
	const candidate = error as { code?: unknown; stderr?: unknown };
	if (typeof candidate.code !== "number" || typeof candidate.stderr !== "string") return false;
	return /error parsing glob|unclosed (character class|alternate group)|unopened alternate group/i.test(
		candidate.stderr,
	);
}

function siftUp(heap: string[], startIdx: number): void {
	let idx = startIdx;
	while (idx > 0) {
		const parent = (idx - 1) >> 1;
		if (PATH_COLLATOR.compare(heap[idx]!, heap[parent]!) <= 0) break;
		[heap[parent], heap[idx]] = [heap[idx]!, heap[parent]!];
		idx = parent;
	}
}

function siftDown(heap: string[]): void {
	let idx = 0;
	const len = heap.length;
	while (true) {
		const left = idx * 2 + 1;
		if (left >= len) break;
		const right = left + 1;
		const largest =
			right < len && PATH_COLLATOR.compare(heap[right]!, heap[left]!) > 0 ? right : left;
		if (PATH_COLLATOR.compare(heap[largest]!, heap[idx]!) <= 0) break;
		[heap[idx], heap[largest]] = [heap[largest]!, heap[idx]!];
		idx = largest;
	}
}

/**
 * Maintains a bounded max-heap of the `capacity` lexicographically smallest
 * paths under `PATH_COLLATOR`, keeping the largest retained path at index 0.
 * Returns `true` if any entry was dropped or replaced due to the capacity bound.
 */
function pushTopKPath(heap: string[], candidate: string, capacity: number): boolean {
	if (heap.length < capacity) {
		heap.push(candidate);
		siftUp(heap, heap.length - 1);
		return false;
	}
	if (capacity <= 0 || PATH_COLLATOR.compare(candidate, heap[0]!) >= 0) return true;
	heap[0] = candidate;
	siftDown(heap);
	return true;
}

async function filterRegularFiles(
	rootReal: string,
	candidates: string[],
	maxRegularFiles: number,
): Promise<string[]> {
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
		let evicted = false;

		const res = await runSpawnDelimitedStream({
			command: git,
			args: [
				...GIT_READONLY_FLAGS,
				"ls-files", "--cached", "--others", "--exclude-standard", "-z",
				"--", relTarget,
			],
			cwd: rootReal,
			env: gitEnvironment(undefined),
			timeoutMs: SEARCH_TIMEOUT_MS,
			maxStderrBytes: SEARCH_STDERR_MAX_BYTES,
			sigkillGraceMs: SEARCH_SIGKILL_GRACE_MS,
			delimiter: "\0",
			onRecord: (raw) => {
				const trimmed = raw.trim();
				if (!trimmed) return;
				const normalized = trimmed.replace(/\\/g, "/");
				if (normalized === ".git" || normalized.startsWith(".git/")) return;
				if (globMatcher && !globMatcher(normalized)) return;
				if (Number.isFinite(heapCapacity)) {
					if (pushTopKPath(candidates, normalized, heapCapacity)) evicted = true;
				} else {
					candidates.push(normalized);
				}
			},
		});

		if (!isCleanStreamExit(res)) return null;

		candidates.sort((a, b) => PATH_COLLATOR.compare(a, b));
		const files = await filterRegularFiles(rootReal, candidates, maxRegularFiles);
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
export async function findRepositoryFiles(
	repoDir: string,
	options: FindOptions = {},
): Promise<FindResult> {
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
			return { files: found.slice(0, limit), truncated: found.length > limit };
		} catch (error) {
			if (isInvalidFdGlobError(error, options.pattern)) skipGitFallback = true;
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
		rootReal, target, limit + 1, options.pattern,
	);
	return { files: filtered.slice(0, limit), truncated: walkTruncated || filtered.length > limit };
}
