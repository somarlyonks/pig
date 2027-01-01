import type { Dirent } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { isWithinRoot } from "../checkout-path.ts";
import { isSafeRepositoryPath } from "../diff.ts";
import { pathExists } from "./binaries.ts";

const MAX_RESULTS_LIMIT = 200;
const DEFAULT_MAX_WALK_VISITED = 100_000;
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

export const PATH_COLLATOR = new Intl.Collator();

export function clampLimit(raw: number | undefined, fallback: number): number {
	if (raw === undefined || !Number.isFinite(raw)) return fallback;
	return Math.max(1, Math.min(MAX_RESULTS_LIMIT, Math.trunc(raw)));
}

export async function resolveSearchRoot(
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

export function globToRegExp(glob: string): RegExp {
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

async function resolveEntryKind(entry: Dirent, fullPath: string): Promise<"dir" | "file" | null> {
	let kind: {
		isSymbolicLink(): boolean;
		isDirectory(): boolean;
		isFile(): boolean;
	} = entry;
	if (!kind.isSymbolicLink() && !kind.isDirectory() && !kind.isFile()) {
		// Fallback for filesystems where Dirent omits d_type (DT_UNKNOWN).
		try {
			kind = await lstat(fullPath);
		} catch {
			return null;
		}
	}
	if (kind.isSymbolicLink()) return null;
	if (kind.isDirectory()) return "dir";
	return kind.isFile() ? "file" : null;
}

async function walkFiles(
	rootReal: string,
	dir: string,
	out: string[],
	globMatcher: (relPath: string) => boolean,
	maxMatches: number,
	maxVisited: number,
	state: WalkState,
): Promise<boolean> {
	const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
		PATH_COLLATOR.compare(a.name, b.name),
	);
	for (const entry of entries) {
		if (SKIPPED_DIRS.has(entry.name)) continue;
		const full = join(dir, entry.name);
		const kind = await resolveEntryKind(entry, full);
		if (kind === "dir") {
			if (await walkFiles(rootReal, full, out, globMatcher, maxMatches, maxVisited, state)) {
				return true;
			}
			continue;
		}
		if (kind !== "file") continue;
		if (state.visited >= maxVisited) {
			state.truncated = true;
			return true;
		}
		state.visited += 1;
		const rel = relative(rootReal, full).replace(/\\/g, "/");
		if (!globMatcher(rel)) continue;
		out.push(rel);
		if (out.length >= maxMatches) return true;
	}
	return false;
}

export async function collectWalkedFiles(
	rootReal: string,
	target: string,
	maxMatches: number,
	glob?: string,
	maxVisited = DEFAULT_MAX_WALK_VISITED,
): Promise<{ files: string[]; truncated: boolean }> {
	const files: string[] = [];
	const globMatcher = glob ? compileGlobMatcher(glob) : () => true;
	if ((await lstat(target)).isFile()) {
		const rel = relative(rootReal, target).replace(/\\/g, "/");
		if (globMatcher(rel)) {
			files.push(rel);
		}
		return { files, truncated: false };
	}
	const state: WalkState = { visited: 0, truncated: false };
	await walkFiles(rootReal, target, files, globMatcher, maxMatches, maxVisited, state);
	return { files, truncated: state.truncated };
}
