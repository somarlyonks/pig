import { lstatSync, readlinkSync, realpathSync } from "node:fs";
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
	return raw.split(/[/\\]+/).filter((segment) => segment !== "" && segment !== ".");
}

function stripRootPrefix(absPath: string, realRoot: string, resolvedRoot: string): string | null {
	for (const root of resolvedRoot !== realRoot ? [realRoot, resolvedRoot] : [realRoot]) {
		if (absPath === root) return "";
		if (absPath.startsWith(`${root}/`) || absPath.startsWith(`${root}\\`)) {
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
 * Verifies that `rawPath` resolves strictly inside `rootDir` by walking every
 * path component with `lstatSync` and resolving symbolic links (including
 * dangling links and multi-hop chains) with `readlinkSync`, while rejecting
 * home-directory (`~`) and `file://` expansions that `NodeExecutionEnv` would
 * resolve outside the checkout.
 */
export function isPathInsideCheckout(rootDir: string, rawPath: string): boolean {
	if (!rootDir || rootDir.includes("\0")) return false;
	if (!rawPath || rawPath.includes("\0")) return false;
	if (hasDisallowedSchemeOrHomePrefix(rawPath)) return false;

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
		if (suffix === null) return false;
		segments = splitPathSegments(suffix);
	} else {
		segments = splitPathSegments(rawPath);
	}

	let hops = 0;
	while (segments.length > 0) {
		const segment = segments.shift()!;
		if (segment === "..") {
			current = dirname(current);
			if (!isWithinRoot(realRoot, current)) return false;
			continue;
		}

		const candidate = join(current, segment);
		if (!isWithinRoot(realRoot, candidate)) return false;

		let stat;
		try {
			stat = lstatSync(candidate);
		} catch (error) {
			if (isMissingPathError(error)) {
				current = candidate;
				continue;
			}
			return false;
		}

		if (stat.isSymbolicLink()) {
			hops += 1;
			if (hops > MAX_SYMLINK_HOPS) return false;

			let linkTarget: string;
			try {
				linkTarget = readlinkSync(candidate);
			} catch {
				return false;
			}
			if (linkTarget.includes("\0")) return false;

			if (isAbsolute(linkTarget)) {
				const suffix = stripRootPrefix(linkTarget, realRoot, resolvedRoot);
				if (suffix === null) return false;
				current = realRoot;
				segments = [...splitPathSegments(suffix), ...segments];
			} else {
				// `current` is already the resolved parent directory of `candidate`.
				segments = [...splitPathSegments(linkTarget), ...segments];
			}
			continue;
		}

		current = candidate;
	}

	return isWithinRoot(realRoot, current);
}

/**
 * Verifies that `.pig` and `.pig/review.json` inside `rootDir` are not symlinks
 * (whether existing or dangling) and resolve strictly inside `realpathSync(rootDir)`.
 */
export function isSafeReviewWriteTarget(rootDir: string, rawPath: string): boolean {
	if (!isPathInsideCheckout(rootDir, rawPath)) {
		return false;
	}
	let realRoot: string;
	try {
		realRoot = realpathSync(resolve(rootDir));
	} catch {
		return false;
	}

	const pigDir = join(realRoot, ".pig");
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

	const reviewFile = join(pigDir, "review.json");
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
