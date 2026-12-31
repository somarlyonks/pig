import { lstat, readlink, realpath, rm, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSafeRepositoryPath } from "./diff.ts";

export class CheckoutPathError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CheckoutPathError";
	}
}

export function isCheckoutPathError(error: unknown): boolean {
	if (error instanceof CheckoutPathError) {
		return true;
	}
	const code = errorCode(error);
	return code === "ELOOP" || code === "ENOTDIR";
}

export function rootPrefixFor(realRoot: string): string {
	return realRoot.endsWith(sep) ? realRoot : realRoot + sep;
}

export function assertWithinRoot(
	candidate: string,
	rootPrefix: string,
	originalPath: string,
): void {
	if (!candidate.startsWith(rootPrefix)) {
		throw new CheckoutPathError(`Workspace path escapes the checkout: ${originalPath}`);
	}
}

export async function assertNonSymlinkWithinRoot(
	candidate: string,
	stat: { isSymbolicLink(): boolean },
	rootPrefix: string,
	originalPath: string,
): Promise<void> {
	if (stat.isSymbolicLink()) {
		throw new CheckoutPathError(`Workspace path traverses a symbolic link: ${originalPath}`);
	}
	assertWithinRoot(await realpath(candidate), rootPrefix, originalPath);
}

const MAX_SYMLINK_HOPS = 40;

function isWithinRoot(realRoot: string, targetPath: string): boolean {
	const rel = relative(realRoot, targetPath);
	return (
		rel === "" ||
		(rel !== ".." &&
			!rel.startsWith(`..${sep}`) &&
			!rel.startsWith("../") &&
			!rel.startsWith("..\\") &&
			!isAbsolute(rel))
	);
}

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
	if (!rootDir || rootDir.includes("\0")) return null;
	if (!rawPath || rawPath.includes("\0")) return null;
	if (hasDisallowedSchemeOrHomePrefix(rawPath)) return null;

	const resolvedRoot = resolve(rootDir);
	let realRoot: string;
	let rootExists = true;
	try {
		realRoot = await realpath(resolvedRoot);
	} catch {
		realRoot = resolvedRoot;
		rootExists = false;
	}

	let current = realRoot;
	let segments: string[];
	if (isAbsolute(rawPath)) {
		const suffix = stripRootPrefix(rawPath, realRoot, resolvedRoot);
		if (suffix === null) return null;
		segments = splitPathSegments(suffix);
	} else {
		segments = splitPathSegments(rawPath);
	}

	let hops = 0;
	let missing = false;
	while (segments.length > 0) {
		const segment = segments.shift()!;
		if (segment === "..") {
			if (missing) return null;
			current = dirname(current);
			if (!isWithinRoot(realRoot, current)) return null;
			continue;
		}

		const candidate = join(current, segment);
		if (!isWithinRoot(realRoot, candidate)) return null;

		if (missing) {
			current = candidate;
			continue;
		}

		let stat;
		try {
			stat = await lstat(candidate);
		} catch (error) {
			if (isMissingPathError(error)) {
				missing = true;
				current = candidate;
				continue;
			}
			return null;
		}

		if (stat.isSymbolicLink()) {
			hops += 1;
			if (hops > MAX_SYMLINK_HOPS) return null;

			let linkTarget: string;
			try {
				linkTarget = await readlink(candidate);
			} catch {
				return null;
			}
			if (linkTarget.includes("\0")) return null;

			if (isAbsolute(linkTarget)) {
				const suffix = stripRootPrefix(linkTarget, realRoot, resolvedRoot);
				if (suffix === null) return null;
				current = realRoot;
				segments = [...splitPathSegments(suffix), ...segments];
			} else {
				// `current` is already the resolved parent directory of `candidate`.
				segments = [...splitPathSegments(linkTarget), ...segments];
			}
			continue;
		}

		if (!stat.isDirectory() && segments.length > 0) {
			return null;
		}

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

	try {
		const pigStats = await lstat(pigDir);
		if (pigStats.isSymbolicLink() || !pigStats.isDirectory()) {
			return false;
		}
		if (!isWithinRoot(realRoot, await realpath(pigDir))) {
			return false;
		}
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			return false;
		}
	}

	try {
		const reviewStats = await lstat(reviewFile);
		if (reviewStats.isSymbolicLink() || !reviewStats.isFile()) {
			return false;
		}
		if (!isWithinRoot(realRoot, await realpath(reviewFile))) {
			return false;
		}
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			return false;
		}
	}

	return true;
}

export interface SafeCheckoutParent {
	realRoot: string;
	rootPrefix: string;
	parentDir: string;
	targetName: string;
}

/**
 * Validates that a repository-relative `path` is safe and that every existing
 * parent directory inside `repoDir` is a real directory contained within
 * `realpath(repoDir)` (never a symbolic link or checkout escape). Returns
 * `null` if `repoDir` or any parent segment does not exist on disk.
 */
export async function assertSafeCheckoutParents(
	repoDir: string,
	path: string,
): Promise<SafeCheckoutParent | null> {
	if (!isSafeRepositoryPath(path)) {
		throw new CheckoutPathError(`Unsafe workspace path: ${path}`);
	}
	let realRoot: string;
	try {
		realRoot = await realpath(repoDir);
	} catch (error) {
		if (isMissingPathError(error)) return null;
		throw error;
	}
	const rootPrefix = rootPrefixFor(realRoot);
	const segments = path.split("/");
	const parentSegments = segments.slice(0, -1);

	let current = realRoot;
	for (const segment of parentSegments) {
		current = resolve(current, segment);
		assertWithinRoot(current, rootPrefix, path);

		let stat;
		try {
			stat = await lstat(current);
		} catch (error) {
			if (isMissingPathError(error)) return null;
			throw error;
		}

		await assertNonSymlinkWithinRoot(current, stat, rootPrefix, path);
	}

	return {
		realRoot,
		rootPrefix,
		parentDir: current,
		targetName: segments[segments.length - 1]!,
	};
}

/**
 * Safely removes a path inside `repoDir`. Rejects any symlinked parent
 * directories or checkout escapes so deletion cannot reach outside `repoDir`,
 * while allowing a final-component symbolic link to be unlinked without
 * touching its target.
 */
export async function removeCheckoutPath(repoDir: string, path: string): Promise<void> {
	const parent = await assertSafeCheckoutParents(repoDir, path);
	if (!parent) return;

	const target = resolve(parent.parentDir, parent.targetName);
	assertWithinRoot(target, parent.rootPrefix, path);

	let targetStat;
	try {
		targetStat = await lstat(target);
	} catch (error) {
		if (isMissingPathError(error)) return;
		throw error;
	}

	if (targetStat.isSymbolicLink()) {
		try {
			await unlink(target);
		} catch (error) {
			if (errorCode(error) !== "ENOENT") {
				throw error;
			}
		}
		return;
	}

	assertWithinRoot(await realpath(target), parent.rootPrefix, path);
	await rm(target, { recursive: true, force: true });
}
