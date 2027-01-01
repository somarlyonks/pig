import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GitError, runGit, type GitAuth } from "./exec.ts";
import { assertSafeGitRef } from "./safety.ts";

export function repositoryUrl(fullName: string): string {
	return `https://github.com/${fullName}.git`;
}

export async function addLocalExclude(repoDir: string): Promise<void> {
	const excludePath = join(repoDir, ".git", "info", "exclude");
	await mkdir(dirname(excludePath), { recursive: true });
	let current = "";
	try {
		current = await readFile(excludePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}
	if (!current.includes(".pig/")) {
		await appendFile(
			excludePath,
			`${current.endsWith("\n") || current === "" ? "" : "\n"}.pig/\n`,
		);
	}
}

export interface PrepareRepositoryOptions {
	dir: string;
	fullName: string;
	ref: string;
	auth: GitAuth;
	signal?: AbortSignal | undefined;
	detached?: boolean | undefined;
	localBranch?: string | undefined;
	depth?: number | undefined;
	remoteUrl?: string | undefined;
}

export function assertCheckoutBranch(options: {
	detached?: boolean | undefined;
	localBranch?: string | undefined;
}): void {
	if (!options.detached) {
		if (!options.localBranch) {
			throw new Error("localBranch is required when checking out a branch");
		}
		assertSafeGitRef(options.localBranch);
	}
}

export async function initRepoWithOrigin(
	dir: string,
	remoteUrl: string,
	signal?: AbortSignal | undefined,
): Promise<void> {
	await mkdir(dir, { recursive: true });
	await runGit(["init", "-q"], { cwd: dir, signal });
	await runGit(["remote", "add", "origin", remoteUrl], { cwd: dir, signal });
}

export async function checkoutFetchHead(options: {
	dir: string;
	detached?: boolean | undefined;
	localBranch?: string | undefined;
	signal?: AbortSignal | undefined;
}): Promise<void> {
	const args = options.detached
		? ["checkout", "-q", "--detach", "FETCH_HEAD"]
		: ["checkout", "-q", "-B", options.localBranch!, "FETCH_HEAD"];
	await runGit(args, { cwd: options.dir, signal: options.signal });
	await addLocalExclude(options.dir);
}

export async function prepareRepository(options: PrepareRepositoryOptions): Promise<void> {
	assertSafeGitRef(options.ref);
	assertCheckoutBranch(options);
	await initRepoWithOrigin(
		options.dir,
		options.remoteUrl ?? repositoryUrl(options.fullName),
		options.signal,
	);
	await runGit(
		["fetch", "--no-tags", "--depth", String(options.depth ?? 30), "origin", options.ref],
		{ cwd: options.dir, auth: options.auth, signal: options.signal },
	);
	await checkoutFetchHead(options);
}

export async function listChangedPaths(
	cwd: string,
	signal?: AbortSignal | undefined,
): Promise<string[]> {
	const [tracked, untracked] = await Promise.all([
		runGit(["diff", "--name-only", "-z", "HEAD"], { cwd, signal }),
		runGit(["ls-files", "--others", "--exclude-standard", "-z"], {
			cwd,
			signal,
		}),
	]);
	const paths = `${tracked.stdout}\0${untracked.stdout}`
		.split("\0")
		.filter((path) => path.length > 0);
	return [...new Set(paths)].sort();
}

export interface CommitOptions {
	cwd: string;
	message: string;
	name: string;
	email: string;
	signal?: AbortSignal | undefined;
}

export async function headCommit(cwd: string, signal?: AbortSignal | undefined): Promise<string> {
	const result = await runGit(["rev-parse", "HEAD"], { cwd, signal });
	return result.stdout.trim();
}

export async function resetSoftTo(
	cwd: string,
	sha: string,
	signal?: AbortSignal | undefined,
): Promise<void> {
	await runGit(["reset", "--soft", sha], { cwd, signal });
}

export async function commitAll(options: CommitOptions): Promise<string | null> {
	await runGit(["add", "-A"], { cwd: options.cwd, signal: options.signal });
	const diff = await runGit(["diff", "--cached", "--quiet"], {
		cwd: options.cwd,
		signal: options.signal,
		allowFailure: true,
	});
	if (diff.code === 0) {
		return null;
	}
	if (diff.code !== 1) {
		const detail = diff.stderr.trim() || `exited with code ${diff.code}`;
		throw new GitError(`git diff failed: ${detail.slice(0, 5000)}`, diff.stderr);
	}
	await runGit(
		[
			"-c",
			`user.name=${options.name}`,
			"-c",
			`user.email=${options.email}`,
			"commit",
			"-q",
			"-m",
			options.message,
		],
		{ cwd: options.cwd, signal: options.signal },
	);
	return headCommit(options.cwd, options.signal);
}

export async function pushBranch(options: {
	cwd: string;
	branch: string;
	force: boolean;
	remoteUrl: string;
	auth: GitAuth;
	signal?: AbortSignal | undefined;
}): Promise<void> {
	assertSafeGitRef(options.branch);
	const args = ["push", "--porcelain"];
	if (options.force) {
		args.push("--force");
	}
	args.push(options.remoteUrl, `HEAD:refs/heads/${options.branch}`);
	await runGit(args, {
		cwd: options.cwd,
		auth: options.auth,
		signal: options.signal,
		timeoutMs: 15 * 60 * 1000,
	});
}
