import {
	constants,
	lstat,
	mkdir,
	open,
	realpath,
	rm,
	unlink,
	type FileHandle,
} from "node:fs/promises";
import { resolve } from "node:path";
import { errorCode, isMissingPathError, isWithinRoot } from "./checkout-containment.ts";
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

export interface SafeCheckoutParent {
	realRoot: string;
	parentDir: string;
	targetName: string;
}

function assertWithinRoot(
	candidate: string,
	realRoot: string,
	originalPath: string,
): void {
	if (!isWithinRoot(realRoot, candidate, "strict-child")) {
		throw new CheckoutPathError(`Workspace path escapes the checkout: ${originalPath}`);
	}
}

async function assertNonSymlinkWithinRoot(
	candidate: string,
	stat: { isSymbolicLink(): boolean },
	realRoot: string,
	originalPath: string,
): Promise<void> {
	if (stat.isSymbolicLink()) {
		throw new CheckoutPathError(`Workspace path traverses a symbolic link: ${originalPath}`);
	}
	assertWithinRoot(await realpath(candidate), realRoot, originalPath);
}

function parseSafeCheckoutSegments(path: string): { segments: string[]; targetName: string } {
	if (!isSafeRepositoryPath(path)) {
		throw new CheckoutPathError(`Unsafe workspace path: ${path}`);
	}
	const segments = path.split("/");
	const targetName = segments[segments.length - 1];
	if (!targetName) {
		throw new CheckoutPathError(`Unsafe workspace path: ${path}`);
	}
	return { segments, targetName };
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
	const { segments, targetName } = parseSafeCheckoutSegments(path);

	let realRoot: string;
	try {
		realRoot = await realpath(repoDir);
	} catch (error) {
		if (isMissingPathError(error)) return null;
		throw error;
	}

	let current = realRoot;
	for (const segment of segments.slice(0, -1)) {
		current = resolve(current, segment);
		assertWithinRoot(current, realRoot, path);

		let stat;
		try {
			stat = await lstat(current);
		} catch (error) {
			if (isMissingPathError(error)) return null;
			throw error;
		}
		await assertNonSymlinkWithinRoot(current, stat, realRoot, path);
	}

	return { realRoot, parentDir: current, targetName };
}

async function ensureSafeCheckoutParents(
	repoDir: string,
	path: string,
): Promise<SafeCheckoutParent> {
	const { segments, targetName } = parseSafeCheckoutSegments(path);
	const realRoot = await realpath(repoDir);

	let current = realRoot;
	for (const segment of segments.slice(0, -1)) {
		current = resolve(current, segment);
		assertWithinRoot(current, realRoot, path);

		try {
			await mkdir(current);
			continue;
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
		}

		const stat = await lstat(current);
		if (!stat.isSymbolicLink() && !stat.isDirectory()) {
			throw new CheckoutPathError(`Workspace path parent is not a directory: ${path}`);
		}
		await assertNonSymlinkWithinRoot(current, stat, realRoot, path);
	}

	return { realRoot, parentDir: current, targetName };
}

/**
 * Resolves a repository-relative path inside `repoDir` while walking every
 * component with `lstat` and verifying `realpath` containment. Rejects
 * any existing or dangling symbolic link segment and any path that escapes the
 * checkout root.
 */
export async function resolveCheckoutPath(repoDir: string, path: string): Promise<string> {
	const { segments } = parseSafeCheckoutSegments(path);
	const realRoot = await realpath(repoDir);

	let current = realRoot;
	for (const segment of segments) {
		current = resolve(current, segment);
		assertWithinRoot(current, realRoot, path);

		let stat;
		try {
			stat = await lstat(current);
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				const finalPath = resolve(realRoot, ...segments);
				assertWithinRoot(finalPath, realRoot, path);
				return finalPath;
			}
			throw error;
		}

		await assertNonSymlinkWithinRoot(current, stat, realRoot, path);
	}

	return current;
}

/**
 * Safely writes a file inside `repoDir` in a single-pass parent walk, rejecting
 * symlinked parents or targets, creating missing parent directories, and opening
 * the target with `O_NOFOLLOW` to prevent TOCTOU symlink races.
 */
export async function writeCheckoutFile(
	repoDir: string,
	path: string,
	content: string | Uint8Array,
): Promise<void> {
	const parent = await ensureSafeCheckoutParents(repoDir, path);
	const finalPath = resolve(parent.parentDir, parent.targetName);
	assertWithinRoot(finalPath, parent.realRoot, path);
	try {
		const targetStat = await lstat(finalPath);
		await assertNonSymlinkWithinRoot(finalPath, targetStat, parent.realRoot, path);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			throw error;
		}
	}

	const flags =
		constants.O_WRONLY |
		constants.O_CREAT |
		constants.O_TRUNC |
		(constants.O_NOFOLLOW ?? 0);
	const handle = await open(finalPath, flags, 0o666);
	try {
		await handle.writeFile(content);
	} finally {
		await handle.close();
	}
}

/**
 * Safely reads a UTF-8 text file inside `repoDir`, returning `null` if the file
 * does not exist, a parent segment is not a directory, or the target is not a
 * regular file (e.g. directory or FIFO), while rejecting any symlink traversal
 * or checkout escape.
 */
export async function readCheckoutTextFile(repoDir: string, path: string): Promise<string | null> {
	let absolute: string;
	try {
		absolute = await resolveCheckoutPath(repoDir, path);
	} catch (error) {
		if (isMissingPathError(error)) return null;
		throw error;
	}
	let handle: FileHandle;
	try {
		handle = await open(
			absolute,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
	} catch (error) {
		if (isMissingPathError(error)) return null;
		throw error;
	}
	try {
		if (!(await handle.stat()).isFile()) return null;
		return await handle.readFile("utf8");
	} finally {
		await handle.close();
	}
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
	assertWithinRoot(target, parent.realRoot, path);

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

	assertWithinRoot(await realpath(target), parent.realRoot, path);
	await rm(target, { recursive: true, force: true });
}
