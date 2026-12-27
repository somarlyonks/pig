import { lstatSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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

function errorCode(error: unknown): string | undefined {
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

function isMissingPathError(error: unknown): boolean {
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

/**
 * Resolves `rawPath` left-to-right inside `rootDir` (matching kernel `namei`
 * semantics), expanding every symlink component via `lstatSync` + `readlinkSync`
 * before processing any subsequent `..` segment. Returns the resolved path
 * inside `realpathSync(rootDir)` or `null` if invalid, cyclic, or escaping.
 */
function resolveCheckoutPath(rootDir: string, rawPath: string): string | null {
	if (!rootDir || rootDir.includes("\0")) return null;
	if (!rawPath || rawPath.includes("\0")) return null;
	if (hasDisallowedSchemeOrHomePrefix(rawPath)) return null;

	const resolvedRoot = resolve(rootDir);
	let realRoot: string;
	try {
		realRoot = realpathSync(resolvedRoot);
	} catch {
		realRoot = resolvedRoot;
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
			stat = lstatSync(candidate);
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
				linkTarget = readlinkSync(candidate);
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

	return isWithinRoot(realRoot, current) ? current : null;
}

/**
 * Verifies that `rawPath` resolves strictly inside `rootDir` by walking every
 * path component with `lstatSync` and resolving symbolic links (including
 * dangling links and multi-hop chains) with `readlinkSync`, while rejecting
 * home-directory (`~`) and `file://` expansions that `NodeExecutionEnv` would
 * resolve outside the checkout.
 */
export function isPathInsideCheckout(rootDir: string, rawPath: string): boolean {
	return resolveCheckoutPath(rootDir, rawPath) !== null;
}

/**
 * Verifies that `rawPath` resolves directly to `.pig/review.json` inside
 * `realpathSync(rootDir)` and that neither `.pig` nor `.pig/review.json` is a
 * symlink (whether existing or dangling).
 */
export function isSafeReviewWriteTarget(rootDir: string, rawPath: string): boolean {
	if (rawPath.includes("\\")) {
		return false;
	}
	const resolvedTarget = resolveCheckoutPath(rootDir, rawPath);
	if (resolvedTarget === null) {
		return false;
	}
	let realRoot: string;
	try {
		realRoot = realpathSync(resolve(rootDir));
	} catch {
		return false;
	}

	const pigDir = join(realRoot, ".pig");
	const reviewFile = join(pigDir, "review.json");
	if (resolvedTarget !== reviewFile) {
		return false;
	}

	try {
		const pigStats = lstatSync(pigDir);
		if (pigStats.isSymbolicLink() || !pigStats.isDirectory()) {
			return false;
		}
		if (!isWithinRoot(realRoot, realpathSync(pigDir))) {
			return false;
		}
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			return false;
		}
	}

	try {
		const reviewStats = lstatSync(reviewFile);
		if (reviewStats.isSymbolicLink() || !reviewStats.isFile()) {
			return false;
		}
		if (!isWithinRoot(realRoot, realpathSync(reviewFile))) {
			return false;
		}
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			return false;
		}
	}

	return true;
}

/**
 * Reads a UTF-8 regular file inside `rootDir` without following symlinks at the
 * target or allowing any path component to escape `realpathSync(rootDir)`.
 * Returns `null` when the file is missing, is a symlink or non-regular file, or
 * resolves outside the checkout.
 */
export function readCheckoutTextFile(rootDir: string, relativePath: string): string | null {
	const resolved = resolveCheckoutPath(rootDir, relativePath);
	if (resolved === null) return null;

	const resolvedRoot = resolve(rootDir);
	let realRoot: string;
	try {
		realRoot = realpathSync(resolvedRoot);
	} catch {
		return null;
	}

	const relPath = isAbsolute(relativePath)
		? stripRootPrefix(relativePath, realRoot, resolvedRoot)
		: relativePath;
	if (relPath === null) return null;

	const directTarget = resolve(realRoot, relPath);
	if (!isWithinRoot(realRoot, directTarget) || directTarget === realRoot) {
		return null;
	}

	let stat;
	try {
		stat = lstatSync(directTarget);
	} catch {
		return null;
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		return null;
	}

	let realTarget: string;
	try {
		realTarget = realpathSync(directTarget);
	} catch {
		return null;
	}
	if (!isWithinRoot(realRoot, realTarget) || realTarget === realRoot) {
		return null;
	}

	try {
		return readFileSync(realTarget, "utf8");
	} catch {
		return null;
	}
}

/**
 * Removes any pre-existing `.pig/review.json` and clears symlinked or
 * non-directory `.pig` / `.pig/context` entries after checking out an untrusted
 * pull request so pre-committed files or symlinks cannot forge review output or
 * redirect context writes outside the checkout.
 */
export function clearReviewArtifacts(repoDir: string): void {
	const pigDir = join(repoDir, ".pig");
	let pigStat;
	try {
		pigStat = lstatSync(pigDir);
	} catch (error) {
		if (isMissingPathError(error)) return;
		throw error;
	}
	if (pigStat.isSymbolicLink() || !pigStat.isDirectory()) {
		rmSync(pigDir, { recursive: true, force: true });
		return;
	}

	rmSync(join(pigDir, "review.json"), { recursive: true, force: true });

	const contextDir = join(pigDir, "context");
	let contextStat;
	try {
		contextStat = lstatSync(contextDir);
	} catch (error) {
		if (isMissingPathError(error)) return;
		throw error;
	}
	if (contextStat.isSymbolicLink() || !contextStat.isDirectory()) {
		rmSync(contextDir, { recursive: true, force: true });
		return;
	}

	rmSync(join(contextDir, "pr.json"), { recursive: true, force: true });
	rmSync(join(contextDir, "pr.diff"), { recursive: true, force: true });
}
