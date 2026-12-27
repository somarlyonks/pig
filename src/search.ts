import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { delimiter, join, relative, resolve, sep } from "node:path";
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

function findBinary(name: string): string | null {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

let cachedRg: string | null | undefined;
let cachedFd: string | null | undefined;
let cachedGit: string | null | undefined;

function rgPath(): string | null {
	if (cachedRg === undefined) cachedRg = findBinary("rg");
	return cachedRg;
}

function fdPath(): string | null {
	if (cachedFd === undefined) cachedFd = findBinary("fd") ?? findBinary("fdfind");
	return cachedFd;
}

function gitPath(): string | null {
	if (cachedGit === undefined) cachedGit = findBinary("git");
	return cachedGit;
}

function resolveSearchRoot(repoDir: string, subpath?: string): { rootReal: string; target: string } {
	const rootReal = realpathSync(resolve(repoDir));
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
	if (!existsSync(joined)) {
		throw new Error(`Search path not found: ${subpath}`);
	}
	const targetReal = realpathSync(joined);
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

function matchesGlob(relPath: string, glob: string): boolean {
	const normalized = relPath.replace(/\\/g, "/");
	const pattern = glob.includes("/") ? glob : `**/${glob}`;
	return globToRegExp(pattern).test(normalized);
}

function walkFiles(rootReal: string, dir: string, out: string[], maxFiles: number): boolean {
	let truncated = false;
	const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	for (const entry of entries) {
		if (entry.name === ".git" || entry.name === "node_modules") continue;
		const full = join(dir, entry.name);
		let stats;
		try {
			stats = lstatSync(full);
		} catch {
			continue;
		}
		if (stats.isSymbolicLink()) continue;
		if (stats.isDirectory()) {
			if (walkFiles(rootReal, full, out, maxFiles)) {
				truncated = true;
				break;
			}
		} else if (stats.isFile()) {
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

function capOutputLines(lines: string[], limit: number): { output: string; count: number; truncated: boolean } {
	const kept: string[] = [];
	let bytes = 0;
	let truncated = lines.length > limit;
	for (const raw of lines.slice(0, limit)) {
		const line = raw.length > MAX_LINE_CHARS ? `${raw.slice(0, MAX_LINE_CHARS)}…` : raw;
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
	const { rootReal, target } = resolveSearchRoot(repoDir, options.path);
	const rg = rgPath();
	if (rg) {
		const args = [
			"--hidden",
			"--no-heading",
			"--line-number",
			"--color=never",
			"--glob=!.git/**",
			"--max-filesize=512K",
			`--max-count=${limit}`,
		];
		if (options.ignoreCase) args.push("--ignore-case");
		if (options.literal) args.push("--fixed-strings");
		if (options.glob) args.push("--glob", options.glob);
		args.push("--", pattern, relative(rootReal, target) || ".");
		try {
			const { stdout } = await execFileAsync(rg, args, {
				cwd: rootReal,
				timeout: SEARCH_TIMEOUT_MS,
				maxBuffer: 2 * 1024 * 1024,
			});
			const lines = stdout
				.split(/\r?\n/)
				.filter((line) => line !== "");
			const capped = capOutputLines(lines, limit);
			return { output: capped.output, matches: capped.count, truncated: capped.truncated };
		} catch (error) {
			const exitCode = (error as { code?: unknown }).code;
			if (exitCode === 1) {
				return { output: "", matches: 0, truncated: false };
			}
			// Exit code 2 means invalid regex or search error; surface cleanly.
			const stderr = (error as { stderr?: unknown }).stderr;
			if (exitCode === 2 && typeof stderr === "string" && stderr.trim() !== "") {
				throw new Error(stderr.trim().slice(0, 500));
			}
		}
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
	const targetStat = lstatSync(target);
	if (targetStat.isFile()) {
		files.push(relative(rootReal, target).replace(/\\/g, "/"));
	} else {
		walkFiles(rootReal, target, files, 5_000);
	}
	const hits: string[] = [];
	let truncated = false;
	for (const rel of files) {
		if (options.glob && !matchesGlob(rel, options.glob)) continue;
		const full = join(rootReal, rel);
		let stats;
		try {
			stats = lstatSync(full);
		} catch {
			continue;
		}
		if (stats.size > MAX_FALLBACK_FILE_BYTES) continue;
		let content: string;
		try {
			const buf = readFileSync(full);
			if (buf.includes(0)) continue;
			content = buf.toString("utf8");
		} catch {
			continue;
		}
		const lines = content.split(/\r?\n/);
		for (let idx = 0; idx < lines.length; idx += 1) {
			const line = lines[idx]!;
			if (matcher.test(line)) {
				hits.push(`${rel}:${idx + 1}:${line}`);
				if (hits.length > limit) {
					truncated = true;
					break;
				}
			}
		}
		if (truncated) break;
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

async function listGitFiles(
	rootReal: string,
	relTarget: string,
): Promise<string[] | null> {
	const git = gitPath();
	if (!git || !existsSync(join(rootReal, ".git"))) return null;
	try {
		const { stdout } = await execFileAsync(
			git,
			[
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
				timeout: SEARCH_TIMEOUT_MS,
				maxBuffer: 4 * 1024 * 1024,
			},
		);
		const files: string[] = [];
		for (const raw of stdout.split("\0")) {
			const rel = raw.trim();
			if (!rel || rel === ".git" || rel.startsWith(".git/")) continue;
			try {
				const stats = lstatSync(join(rootReal, rel));
				if (stats.isFile() && !stats.isSymbolicLink()) {
					files.push(rel.replace(/\\/g, "/"));
				}
			} catch {
				// Deleted tracked file or unreadable path.
			}
		}
		return files.sort((a, b) => a.localeCompare(b));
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
	const { rootReal, target } = resolveSearchRoot(repoDir, options.path);
	const relTarget = relative(rootReal, target) || ".";
	const fd = fdPath();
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
		} catch {
			// Fall through to git / pure-Node walker.
		}
	}

	const gitFiles = await listGitFiles(rootReal, relTarget);
	if (gitFiles !== null) {
		const filtered = options.pattern
			? gitFiles.filter((file) => matchesGlob(file, options.pattern!))
			: gitFiles;
		return { files: filtered.slice(0, limit), truncated: filtered.length > limit };
	}

	const all: string[] = [];
	const targetStat = lstatSync(target);
	let walkTruncated = false;
	if (targetStat.isFile()) {
		all.push(relative(rootReal, target).replace(/\\/g, "/"));
	} else {
		walkTruncated = walkFiles(rootReal, target, all, 10_000);
	}
	const filtered = options.pattern
		? all.filter((file) => matchesGlob(file, options.pattern!))
		: all;
	const truncated = walkTruncated || filtered.length > limit;
	return { files: filtered.slice(0, limit), truncated };
}
