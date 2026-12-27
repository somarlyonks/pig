import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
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
	if (typeof error === "object" && error !== null) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ELOOP" || code === "ENOTDIR";
	}
	return false;
}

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
 * component with `lstatSync` and verifying `realpathSync` containment. Rejects
 * any existing or dangling symbolic link segment and any path that escapes the
 * checkout root.
 */
export function resolveCheckoutPath(repoDir: string, path: string): string {
	if (!isSafeRepositoryPath(path)) {
		throw new CheckoutPathError(`Unsafe workspace path: ${path}`);
	}
	const realRoot = realpathSync(repoDir);
	const rootPrefix = rootPrefixFor(realRoot);
	const segments = path.split("/");

	let current = realRoot;
	for (const segment of segments) {
		current = resolve(current, segment);
		assertWithinRoot(current, rootPrefix, path);

		let stat;
		try {
			stat = lstatSync(current);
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
		assertWithinRoot(realpathSync(current), rootPrefix, path);
	}

	return current;
}

function ensureCheckoutParentDirs(repoDir: string, path: string): string {
	const realRoot = realpathSync(repoDir);
	const rootPrefix = rootPrefixFor(realRoot);
	const segments = path.split("/");
	const parentSegments = segments.slice(0, -1);

	let current = realRoot;
	for (const segment of parentSegments) {
		current = resolve(current, segment);
		assertWithinRoot(current, rootPrefix, path);
		try {
			mkdirSync(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
			const stat = lstatSync(current);
			if (stat.isSymbolicLink()) {
				throw new CheckoutPathError(`Workspace path traverses a symbolic link: ${path}`);
			}
			if (!stat.isDirectory()) {
				throw new CheckoutPathError(`Workspace path parent is not a directory: ${path}`);
			}
			assertWithinRoot(realpathSync(current), rootPrefix, path);
		}
	}

	const finalPath = resolve(realRoot, ...segments);
	assertWithinRoot(finalPath, rootPrefix, path);
	return finalPath;
}

/**
 * Safely writes a file inside `repoDir`, rejecting symlinked parents or targets
 * and opening the target with `O_NOFOLLOW` to prevent TOCTOU symlink races.
 */
export function writeCheckoutFile(
	repoDir: string,
	path: string,
	content: string | Uint8Array,
): void {
	resolveCheckoutPath(repoDir, path);
	const absolute = ensureCheckoutParentDirs(repoDir, path);
	const flags =
		constants.O_WRONLY |
		constants.O_CREAT |
		constants.O_TRUNC |
		(constants.O_NOFOLLOW ?? 0);
	const fd = openSync(absolute, flags, 0o666);
	try {
		writeFileSync(fd, content);
	} finally {
		closeSync(fd);
	}
}

/**
 * Safely reads a UTF-8 text file inside `repoDir`, returning `null` if the file
 * does not exist, a parent segment is not a directory, or the target is not a
 * regular file (e.g. directory or FIFO), while rejecting any symlink traversal
 * or checkout escape.
 */
export function readCheckoutTextFile(repoDir: string, path: string): string | null {
	let absolute: string;
	try {
		absolute = resolveCheckoutPath(repoDir, path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
	let fd: number;
	try {
		fd = openSync(
			absolute,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
	try {
		if (!fstatSync(fd).isFile()) return null;
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

/**
 * Safely removes a path inside `repoDir`. Rejects any symlinked parent
 * directories or checkout escapes so deletion cannot reach outside `repoDir`,
 * while allowing a final-component symbolic link to be unlinked without
 * touching its target.
 */
export async function removeCheckoutPath(repoDir: string, path: string): Promise<void> {
	if (!isSafeRepositoryPath(path)) {
		throw new CheckoutPathError(`Unsafe workspace path: ${path}`);
	}
	let realRoot: string;
	try {
		realRoot = realpathSync(repoDir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return;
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
			stat = lstatSync(current);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") return;
			throw error;
		}

		if (stat.isSymbolicLink()) {
			throw new CheckoutPathError(`Workspace path traverses a symbolic link: ${path}`);
		}
		assertWithinRoot(realpathSync(current), rootPrefix, path);
	}

	const target = resolve(current, segments[segments.length - 1]!);
	assertWithinRoot(target, rootPrefix, path);

	let targetStat;
	try {
		targetStat = lstatSync(target);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return;
		throw error;
	}

	if (targetStat.isSymbolicLink()) {
		try {
			unlinkSync(target);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw error;
			}
		}
		return;
	}

	assertWithinRoot(realpathSync(target), rootPrefix, path);
	await rm(target, { recursive: true, force: true });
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
		writeCheckoutFile(this.repoDir, path, content);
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
