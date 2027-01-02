import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type RootContainmentMode = "inclusive" | "strict-child";

const MAX_SYMLINK_HOPS = 40;

export function errorCode(error: unknown): string | undefined {
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

export function isMissingPathError(error: unknown): boolean {
	const code = errorCode(error);
	return code === "ENOENT" || code === "ENOTDIR";
}

export function isWithinRoot(
	realRoot: string,
	targetPath: string,
	mode: RootContainmentMode = "inclusive",
): boolean {
	const rel = relative(realRoot, targetPath);
	if (rel === "") {
		return mode === "inclusive";
	}
	return (
		rel !== ".." &&
		!rel.startsWith(`..${sep}`) &&
		!rel.startsWith("../") &&
		!rel.startsWith("..\\") &&
		!isAbsolute(rel)
	);
}

function splitPathSegments(raw: string): string[] {
	const parts = sep === "\\" ? raw.split(/[/\\]+/) : raw.split(/\/+/);
	return parts.filter((segment) => segment !== "" && segment !== ".");
}

function stripRootPrefix(absPath: string, realRoot: string, resolvedRoot: string): string | null {
	for (const root of resolvedRoot !== realRoot ? [realRoot, resolvedRoot] : [realRoot]) {
		if (absPath === root) return "";
		if (absPath.startsWith(`${root}/`) || (sep === "\\" && absPath.startsWith(`${root}\\`))) {
			return absPath.slice(root.length + 1);
		}
	}
	return null;
}

function hasDisallowedSchemeOrHomePrefix(rawPath: string): boolean {
	if (rawPath === "~" || rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
		return true;
	}
	return /^file:\/\//i.test(rawPath);
}

interface ResolvedCheckoutPath {
	realRoot: string;
	resolvedPath: string;
	rootExists: boolean;
}

interface NameiWalkInit {
	realRoot: string;
	resolvedRoot: string;
	rootExists: boolean;
	segments: string[];
}

async function initNameiWalk(rootDir: string, rawPath: string): Promise<NameiWalkInit | null> {
	if (!rootDir || rootDir.includes("\0") || !rawPath || rawPath.includes("\0")) {
		return null;
	}
	if (hasDisallowedSchemeOrHomePrefix(rawPath)) return null;

	const resolvedRoot = resolve(rootDir);
	let realRoot = resolvedRoot;
	let rootExists = true;
	try {
		realRoot = await realpath(resolvedRoot);
	} catch {
		rootExists = false;
	}

	const rawSuffix = isAbsolute(rawPath)
		? stripRootPrefix(rawPath, realRoot, resolvedRoot)
		: rawPath;
	if (rawSuffix === null) return null;

	return { realRoot, resolvedRoot, rootExists, segments: splitPathSegments(rawSuffix) };
}

async function lstatOptional(
	candidate: string,
): Promise<Awaited<ReturnType<typeof lstat>> | "missing" | null> {
	try {
		return await lstat(candidate);
	} catch (error) {
		return isMissingPathError(error) ? "missing" : null;
	}
}

function resolveMissingSuffix(
	startPath: string,
	remaining: string[],
	realRoot: string,
	rootExists: boolean,
): ResolvedCheckoutPath | null {
	let current = startPath;
	for (const segment of remaining) {
		if (segment === "..") return null;
		current = join(current, segment);
		if (!isWithinRoot(realRoot, current)) return null;
	}
	return isWithinRoot(realRoot, current)
		? { realRoot, resolvedPath: current, rootExists }
		: null;
}

async function expandSymlinkTarget(
	candidate: string,
	current: string,
	remaining: string[],
	realRoot: string,
	resolvedRoot: string,
	hops: number,
): Promise<{ current: string; segments: string[]; hops: number } | null> {
	const nextHops = hops + 1;
	if (nextHops > MAX_SYMLINK_HOPS) return null;

	let linkTarget: string;
	try {
		linkTarget = await readlink(candidate);
	} catch {
		return null;
	}
	if (linkTarget.includes("\0")) return null;

	if (!isAbsolute(linkTarget)) {
		// `current` is already the resolved parent directory of `candidate`.
		return { current, segments: [...splitPathSegments(linkTarget), ...remaining], hops: nextHops };
	}
	const suffix = stripRootPrefix(linkTarget, realRoot, resolvedRoot);
	if (suffix === null) return null;
	return {
		current: realRoot,
		segments: [...splitPathSegments(suffix), ...remaining],
		hops: nextHops,
	};
}

/**
 * Resolves `rawPath` left-to-right inside `rootDir` (matching kernel `namei`
 * semantics), expanding every symlink component via `lstat` + `readlink`
 * before processing any subsequent `..` segment. Returns the resolved path and
 * `realpath(rootDir)` or `null` if invalid, cyclic, or escaping.
 */
async function resolveNameiPath(
	rootDir: string,
	rawPath: string,
): Promise<ResolvedCheckoutPath | null> {
	const init = await initNameiWalk(rootDir, rawPath);
	if (init === null) return null;

	const { realRoot, resolvedRoot, rootExists } = init;
	let { segments } = init;
	let current = realRoot;
	let hops = 0;

	for (let segment = segments.shift(); segment !== undefined; segment = segments.shift()) {
		if (segment === "..") {
			current = dirname(current);
			if (!isWithinRoot(realRoot, current)) return null;
			continue;
		}

		const candidate = join(current, segment);
		if (!isWithinRoot(realRoot, candidate)) return null;

		const stat = await lstatOptional(candidate);
		if (stat === "missing") {
			return resolveMissingSuffix(candidate, segments, realRoot, rootExists);
		}
		if (stat === null) return null;

		if (stat.isSymbolicLink()) {
			const expanded = await expandSymlinkTarget(
				candidate,
				current,
				segments,
				realRoot,
				resolvedRoot,
				hops,
			);
			if (expanded === null) return null;
			({ current, segments, hops } = expanded);
			continue;
		}

		if (!stat.isDirectory() && segments.length > 0) return null;
		current = candidate;
	}

	return isWithinRoot(realRoot, current)
		? { realRoot, resolvedPath: current, rootExists }
		: null;
}

/**
 * Verifies that `rawPath` resolves strictly inside `rootDir` by walking every
 * path component with `lstat` and resolving symbolic links (including
 * dangling links and multi-hop chains) with `readlink`, while rejecting
 * home-directory (`~`) and `file://` expansions that `NodeExecutionEnv` would
 * resolve outside the checkout.
 */
export async function isPathInsideCheckout(rootDir: string, rawPath: string): Promise<boolean> {
	return (await resolveNameiPath(rootDir, rawPath)) !== null;
}

async function isSafeOptionalEntry(
	realRoot: string,
	target: string,
	kind: "dir" | "file",
): Promise<boolean> {
	try {
		const stats = await lstat(target);
		const okType = kind === "dir" ? stats.isDirectory() : stats.isFile();
		if (stats.isSymbolicLink() || !okType) return false;
		return isWithinRoot(realRoot, await realpath(target));
	} catch (error) {
		return errorCode(error) === "ENOENT";
	}
}

/**
 * Verifies that `rawPath` resolves directly to `.pig/review.json` inside
 * `realpath(rootDir)` and that neither `.pig` nor `.pig/review.json` is a
 * symlink (whether existing or dangling).
 */
export async function isSafeReviewWriteTarget(rootDir: string, rawPath: string): Promise<boolean> {
	if (rawPath.includes("\\")) {
		return false;
	}
	const resolved = await resolveNameiPath(rootDir, rawPath);
	if (resolved === null || !resolved.rootExists) {
		return false;
	}
	const { realRoot, resolvedPath } = resolved;

	const pigDir = join(realRoot, ".pig");
	const reviewFile = join(pigDir, "review.json");
	if (resolvedPath !== reviewFile) {
		return false;
	}

	return (
		(await isSafeOptionalEntry(realRoot, pigDir, "dir")) &&
		(await isSafeOptionalEntry(realRoot, reviewFile, "file"))
	);
}
