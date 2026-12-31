import { constants, lstat, mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import { resolve, sep } from "node:path";
import {
	CheckoutPathError,
	isCheckoutPathError,
	removeCheckoutPath,
} from "../checkout-path.ts";
import { isSafeRepositoryPath } from "../diff.ts";
import {
	commitAll,
	headCommit,
	listChangedPaths,
	pushBranch,
	resetLocalGitConfig,
	resetSoftTo,
	revertWorkflowChanges,
	withGitAskpass,
} from "../git.ts";
import type { WorkArtifactWorkspace } from "../jobs/work-artifact.ts";

export { CheckoutPathError, isCheckoutPathError, removeCheckoutPath };

function rootPrefixFor(realRoot: string): string {
	return realRoot.endsWith(sep) ? realRoot : realRoot + sep;
}

function assertWithinRoot(candidate: string, rootPrefix: string, originalPath: string): void {
	if (!candidate.startsWith(rootPrefix)) {
		throw new CheckoutPathError(`Workspace path escapes the checkout: ${originalPath}`);
	}
}

/**
 * Resolves a repository-relative path inside `repoDir` while walking every
 * component with `lstat` and verifying `realpath` containment. Rejects
 * any existing or dangling symbolic link segment and any path that escapes the
 * checkout root.
 */
export async function resolveCheckoutPath(repoDir: string, path: string): Promise<string> {
	if (!isSafeRepositoryPath(path)) {
		throw new CheckoutPathError(`Unsafe workspace path: ${path}`);
	}
	const realRoot = await realpath(repoDir);
	const rootPrefix = rootPrefixFor(realRoot);
	const segments = path.split("/");

	let current = realRoot;
	for (const segment of segments) {
		current = resolve(current, segment);
		assertWithinRoot(current, rootPrefix, path);

		let stat;
		try {
			stat = await lstat(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				const finalPath = resolve(realRoot, ...segments);
				assertWithinRoot(finalPath, rootPrefix, path);
				return finalPath;
			}
			throw error;
		}

		if (stat.isSymbolicLink()) {
			throw new CheckoutPathError(`Workspace path traverses a symbolic link: ${path}`);
		}
		assertWithinRoot(await realpath(current), rootPrefix, path);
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
	if (!isSafeRepositoryPath(path)) {
		throw new CheckoutPathError(`Unsafe workspace path: ${path}`);
	}
	const realRoot = await realpath(repoDir);
	const rootPrefix = rootPrefixFor(realRoot);
	const segments = path.split("/");
	const parentSegments = segments.slice(0, -1);

	let current = realRoot;
	for (const segment of parentSegments) {
		current = resolve(current, segment);
		assertWithinRoot(current, rootPrefix, path);
		try {
			await mkdir(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
			const stat = await lstat(current);
			if (stat.isSymbolicLink()) {
				throw new CheckoutPathError(`Workspace path traverses a symbolic link: ${path}`);
			}
			if (!stat.isDirectory()) {
				throw new CheckoutPathError(`Workspace path parent is not a directory: ${path}`);
			}
			assertWithinRoot(await realpath(current), rootPrefix, path);
		}
	}

	const finalPath = resolve(current, segments[segments.length - 1]!);
	assertWithinRoot(finalPath, rootPrefix, path);
	try {
		const targetStat = await lstat(finalPath);
		if (targetStat.isSymbolicLink()) {
			throw new CheckoutPathError(`Workspace path traverses a symbolic link: ${path}`);
		}
		assertWithinRoot(await realpath(finalPath), rootPrefix, path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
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
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
	let handle: FileHandle;
	try {
		handle = await open(
			absolute,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
	try {
		if (!(await handle.stat()).isFile()) return null;
		return await handle.readFile("utf8");
	} finally {
		await handle.close();
	}
}

export interface RepoWorkspaceOptions {
	repoDir: string;
	fullName: string;
	remoteUrl: string;
	signal: AbortSignal;
	getGitToken(): Promise<string>;
}

/**
 * Git operations over a checkout that already exists. The runner provisions its
 * checkout from a mirror instead of cloning, so it reuses these rules rather than
 * re-implementing revert, commit, and push policy.
 */
export class RepoWorkspace implements WorkArtifactWorkspace {
	readonly repoDir: string;
	protected readonly fullName: string;
	protected readonly remoteUrl: string;
	protected readonly signal: AbortSignal;
	protected readonly getGitToken: () => Promise<string>;

	constructor(options: RepoWorkspaceOptions) {
		this.repoDir = options.repoDir;
		this.fullName = options.fullName;
		this.remoteUrl = options.remoteUrl;
		this.signal = options.signal;
		this.getGitToken = options.getGitToken;
	}

	async headCommit(): Promise<string> {
		return headCommit(this.repoDir, this.signal);
	}

	async resetSoftTo(sha: string): Promise<void> {
		await resetSoftTo(this.repoDir, sha, this.signal);
	}

	async writeFile(path: string, content: string | Uint8Array): Promise<void> {
		await writeCheckoutFile(this.repoDir, path, content);
	}

	async readTextFile(path: string): Promise<string | null> {
		return readCheckoutTextFile(this.repoDir, path);
	}

	async removePath(path: string): Promise<void> {
		await removeCheckoutPath(this.repoDir, path);
	}

	async listChangedPaths(): Promise<string[]> {
		return listChangedPaths(this.repoDir, this.signal);
	}

	async revertWorkflowChanges(paths: string[]): Promise<{ reverted: string[] }> {
		return revertWorkflowChanges(this.repoDir, paths, this.signal);
	}

	async commitAll(options: {
		message: string;
		name: string;
		email: string;
	}): Promise<string | null> {
		return commitAll({
			cwd: this.repoDir,
			message: options.message,
			name: options.name,
			email: options.email,
			signal: this.signal,
		});
	}

	async pushBranch(options: { branch: string; force: boolean }): Promise<void> {
		await withGitAskpass(async (askpassPath) => {
			await pushBranch({
				cwd: this.repoDir,
				branch: options.branch,
				force: options.force,
				remoteUrl: this.remoteUrl,
				auth: { token: await this.getGitToken(), askpassPath },
				signal: this.signal,
			});
		});
	}

	async resetConfig(): Promise<void> {
		resetLocalGitConfig(this.repoDir, this.fullName);
	}
}
