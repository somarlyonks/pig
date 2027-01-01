import {
	readCheckoutTextFile,
	removeCheckoutPath,
	writeCheckoutFile,
} from "../checkout-path.ts";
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
		await resetLocalGitConfig(this.repoDir, this.fullName);
	}
}
