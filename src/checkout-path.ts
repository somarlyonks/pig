import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_SYMLINK_HOPS = 40;

function isWithinRoot(realRoot: string, targetPath: string): boolean {
	const rel = relative(realRoot, targetPath);
	return (
		rel === "" ||
		(rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel))
	);
}

function errorCode(error: unknown): string | undefined {
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

function hasDisallowedSchemeOrHomePrefix(rawPath: string): boolean {
	if (rawPath === "~" || rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
		return true;
	}
	return /^file:\/\//i.test(rawPath);
}

/**
 * Verifies that `rawPath` resolves strictly inside `rootDir` after resolving
 * symlinks on the target and its nearest existing ancestor (including dangling
 * symlinks), rejecting home-directory (`~`) and `file://` expansions that
 * `NodeExecutionEnv` would resolve outside the checkout.
 */
export function isPathInsideCheckout(rootDir: string, rawPath: string): boolean {
	if (!rootDir || rootDir.includes("\0")) return false;
	if (!rawPath || rawPath.includes("\0")) return false;
	if (hasDisallowedSchemeOrHomePrefix(rawPath)) return false;

	let realRoot: string;
	try {
		realRoot = realpathSync(resolve(rootDir));
	} catch {
		realRoot = resolve(rootDir);
	}

	let currentTarget = resolve(realRoot, rawPath);
	for (let hops = 0; hops <= MAX_SYMLINK_HOPS; hops += 1) {
		let probe = currentTarget;
		const trailingSegments: string[] = [];
		let probeStats: ReturnType<typeof lstatSync> | null = null;

		while (true) {
			try {
				probeStats = lstatSync(probe);
				break;
			} catch (error) {
				const code = errorCode(error);
				if (code !== "ENOENT" && code !== "ENOTDIR") {
					return false;
				}
				const parent = dirname(probe);
				if (parent === probe) return false;
				trailingSegments.unshift(probe.slice(parent.length).replace(/^[/\\]+/, ""));
				probe = parent;
			}
		}

		try {
			const realProbe = realpathSync(probe);
			const finalPath =
				trailingSegments.length > 0 ? join(realProbe, ...trailingSegments) : realProbe;
			return isWithinRoot(realRoot, finalPath);
		} catch (error) {
			if (!probeStats.isSymbolicLink()) {
				return false;
			}
			const code = errorCode(error);
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				return false;
			}
			// Dangling symlink: resolve its link target relative to its real parent
			// and re-validate so dangling symlinks pointing outside `realRoot` are rejected.
			if (hops === MAX_SYMLINK_HOPS) {
				return false;
			}
			let linkTarget: string;
			let realParent: string;
			try {
				linkTarget = readlinkSync(probe);
				realParent = realpathSync(dirname(probe));
			} catch {
				return false;
			}
			const resolvedLink = resolve(realParent, linkTarget);
			currentTarget =
				trailingSegments.length > 0 ? join(resolvedLink, ...trailingSegments) : resolvedLink;
		}
	}

	return false;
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
