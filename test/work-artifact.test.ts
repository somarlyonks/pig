import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { CheckoutPathError } from "../src/checkout-path.ts";
import { LocalJobWorkspace } from "../src/durable/local-workspace.ts";
import { RepoWorkspace } from "../src/durable/repo-workspace.ts";
import type { WorkBriefRequest } from "../src/durable/runner-brief.ts";
import { runGit } from "../src/git.ts";
import {
	collectWorkResult,
	isNonFastForwardPushError,
	type WorkArtifactWorkspace,
} from "../src/jobs/work-artifact.ts";

const BASE_SHA = "1".repeat(40);

function workBrief(overrides: Partial<WorkBriefRequest> = {}): WorkBriefRequest {
	return {
		kind: "work",
		briefId: "job-1:a1",
		jobId: "job-1",
		repo: "acme/app",
		attempt: 1,
		remoteUrl: "https://example.invalid/acme/app.git",
		gitToken: "token",
		checkoutRef: "main",
		localBranch: "pig/1-work",
		defaultBranch: "main",
		target: "new",
		allowWorkflowChanges: false,
		commitAuthor: { name: "pig[bot]", email: "1+pig[bot]@users.noreply.github.com" },
		fallbackCommitTitle: "Do the thing",
		fallbackPrTitle: "Do the thing",
		maxTurns: 10,
		timeoutMs: 60_000,
		model: {
			provider: "faux",
			id: "faux-1",
			name: "Faux",
			api: "openai-completions",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1024,
			maxTokens: 256,
			thinking: null,
		},
		instructions: "Work.",
		prompt: "Do the thing",
		...overrides,
	};
}

interface FakeWorkspace extends WorkArtifactWorkspace {
	readonly pushes: { branch: string; force: boolean }[];
	readonly commits: { message: string }[];
	readonly removed: string[];
	listChangedPathsCalls: number;
	resetConfigCalls: number;
}

function fakeWorkspace(options: {
	resultJson?: string | null;
	changedPaths?: string[];
	changedPathsSequence?: string[][];
	workflowRevert?: string[];
	commitSha?: string | null;
	pushError?: Error;
}): FakeWorkspace {
	const resultJson = options.resultJson ?? null;
	const changedPaths = options.changedPaths ?? ["src/a.ts"];
	const workspace: FakeWorkspace = {
		pushes: [],
		commits: [],
		removed: [],
		listChangedPathsCalls: 0,
		resetConfigCalls: 0,
		async headCommit() {
			return BASE_SHA;
		},
		async resetSoftTo() {},
		async readTextFile(path) {
			return path === ".pig/result.json" ? resultJson : null;
		},
		async removePath(path) {
			workspace.removed.push(path);
		},
		async listChangedPaths() {
			const callIndex = workspace.listChangedPathsCalls;
			workspace.listChangedPathsCalls += 1;
			if (options.changedPathsSequence) {
				return (
					options.changedPathsSequence[callIndex] ??
					options.changedPathsSequence[options.changedPathsSequence.length - 1] ??
					[]
				);
			}
			return changedPaths;
		},
		async revertWorkflowChanges() {
			return { reverted: options.workflowRevert ?? [] };
		},
		async commitAll(commitOptions) {
			workspace.commits.push({ message: commitOptions.message });
			return options.commitSha === undefined ? "2".repeat(40) : options.commitSha;
		},
		async pushBranch(pushOptions) {
			if (options.pushError) throw options.pushError;
			workspace.pushes.push(pushOptions);
		},
		async resetConfig() {
			workspace.resetConfigCalls += 1;
		},
	};
	return workspace;
}

test("refuses to publish a work brief whose agent produced nothing", async () => {
	const workspace = fakeWorkspace({ changedPaths: ["src/a.ts"] });

	const result = await collectWorkResult({
		workspace,
		brief: workBrief(),
		baseSha: BASE_SHA,
		finalText: "   ",
	});

	assert.equal(result.status, "failed");
	assert.equal(result.retryable, true);
	assert.equal(result.commitSha, null);
	assert.equal(result.pushed, false);
	assert.deepEqual(workspace.commits, [], "an unreported change set must not be committed");
	assert.deepEqual(workspace.pushes, [], "it must not be pushed either: no checkpoint describes it");
	assert.deepEqual(workspace.removed, [], "the checkout is left untouched for the retry");
});

test("commits and force-pushes a PiG-named work branch", async () => {
	const workspace = fakeWorkspace({
		resultJson: JSON.stringify({ title: "Add a", commit_message: "feat: add a", summary: "Added" }),
		workflowRevert: [".github/workflows/ci.yml"],
	});

	const result = await collectWorkResult({
		workspace,
		brief: workBrief(),
		baseSha: BASE_SHA,
		finalText: "done",
	});

	assert.equal(result.status, "done");
	assert.equal(result.pushed, true);
	assert.deepEqual(result.revertedWorkflows, [".github/workflows/ci.yml"]);
	assert.equal(workspace.commits[0]?.message, "feat: add a");
	assert.deepEqual(workspace.pushes, [{ branch: "pig/1-work", force: true }]);
	assert.deepEqual(workspace.removed, [".pig"]);
	assert.equal(workspace.resetConfigCalls, 1);
});

test("never force-pushes a pull request head branch", async () => {
	const workspace = fakeWorkspace({
		resultJson: JSON.stringify({ title: "Add b", summary: "Added" }),
	});

	const result = await collectWorkResult({
		workspace,
		brief: workBrief({ target: "head", localBranch: "feature" }),
		baseSha: BASE_SHA,
		finalText: "done",
	});

	assert.equal(result.pushed, true);
	assert.deepEqual(workspace.pushes, [{ branch: "feature", force: false }]);
});

test("reports a stale head when a pull request branch cannot be updated", async () => {
	const workspace = fakeWorkspace({
		resultJson: JSON.stringify({ title: "Add c", summary: "Added" }),
		pushError: new Error(
			"git push failed: error: cannot lock ref 'refs/heads/feature': is at 1 but expected 2",
		),
	});

	const result = await collectWorkResult({
		workspace,
		brief: workBrief({ target: "head", localBranch: "feature" }),
		baseSha: BASE_SHA,
		finalText: "done",
	});

	assert.equal(result.status, "failed");
	assert.equal(result.retryable, true);
	assert.equal(result.pushed, false);
	assert.match(result.error ?? "", /changed while PiG was working/);
});

test("surfaces a non-racing push failure verbatim", async () => {
	const workspace = fakeWorkspace({
		resultJson: JSON.stringify({ title: "Add d", summary: "Added" }),
		pushError: new Error("remote: permission denied"),
	});

	const result = await collectWorkResult({
		workspace,
		brief: workBrief(),
		baseSha: BASE_SHA,
		finalText: "done",
	});

	assert.equal(result.status, "failed");
	assert.equal(result.error, "remote: permission denied");
});

test("does not try to publish when the agent changed nothing", async () => {
	const workspace = fakeWorkspace({
		resultJson: JSON.stringify({ title: "Nothing to do", summary: "No change needed" }),
		changedPaths: [],
	});

	const result = await collectWorkResult({
		workspace,
		brief: workBrief(),
		baseSha: BASE_SHA,
		finalText: "done",
	});

	assert.equal(result.status, "done");
	assert.equal(result.pushed, false);
	assert.equal(result.commitSha, null);
	assert.deepEqual(workspace.commits, []);
});

test("skips the second listChangedPaths scan when no workflow files were reverted", async () => {
	const workspace = fakeWorkspace({
		resultJson: JSON.stringify({ title: "Update a", summary: "Updated" }),
		changedPaths: ["src/a.ts"],
		workflowRevert: [],
	});

	const result = await collectWorkResult({
		workspace,
		brief: workBrief({ allowWorkflowChanges: false }),
		baseSha: BASE_SHA,
		finalText: "done",
	});

	assert.equal(result.status, "done");
	assert.equal(result.pushed, true);
	assert.deepEqual(result.changedPaths, ["src/a.ts"]);
	assert.deepEqual(result.revertedWorkflows, []);
	assert.equal(workspace.listChangedPathsCalls, 1);
});

test("rescans changed paths when revertWorkflowChanges reverted workflow files", async () => {
	const workspace = fakeWorkspace({
		resultJson: JSON.stringify({ title: "Update a", summary: "Updated" }),
		changedPathsSequence: [[".github/workflows/ci.yml", "src/a.ts"], ["src/a.ts"]],
		workflowRevert: [".github/workflows/ci.yml"],
	});

	const result = await collectWorkResult({
		workspace,
		brief: workBrief({ allowWorkflowChanges: false }),
		baseSha: BASE_SHA,
		finalText: "done",
	});

	assert.equal(result.status, "done");
	assert.equal(result.pushed, true);
	assert.deepEqual(result.changedPaths, ["src/a.ts"]);
	assert.deepEqual(result.revertedWorkflows, [".github/workflows/ci.yml"]);
	assert.equal(workspace.listChangedPathsCalls, 2);
});

test("treats locked refs and rejected pushes as races on a head branch", () => {
	for (const message of [
		"! [rejected] feature -> feature (non-fast-forward)",
		"! [rejected] feature -> feature (fetch first)",
		"error: cannot lock ref 'refs/heads/feature'",
		"error: failed to push some refs to 'https://github.com/acme/app.git'",
	]) {
		assert.equal(isNonFastForwardPushError(message), true, message);
	}
	assert.equal(isNonFastForwardPushError("remote: permission denied"), false);
});

function populateFiles(root: string, fileCount: number): void {
	const dirCount = 40;
	for (let d = 0; d < dirCount; d++) {
		mkdirSync(join(root, `dir-${d}`), { recursive: true });
	}
	for (let i = 0; i < fileCount; i++) {
		writeFileSync(join(root, `dir-${i % dirCount}`, `file-${i}.txt`), "payload");
	}
}

async function countEventLoopTurns(fn: () => Promise<void>): Promise<number> {
	let ticks = 0;
	let active = true;
	let handle: NodeJS.Immediate | undefined;
	const tick = () => {
		if (!active) return;
		ticks += 1;
		handle = setImmediate(tick);
	};
	handle = setImmediate(tick);
	try {
		await fn();
	} finally {
		active = false;
		if (handle) clearImmediate(handle);
	}
	return ticks;
}

test("LocalJobWorkspace.cleanup removes a populated checkout without blocking the event loop", async () => {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-local-ws-cleanup-"));
	try {
		const workspace = new LocalJobWorkspace({
			taskId: "job-cleanup-async" as never,
			attempt: 1,
			input: { repo: "acme/app" } as never,
			config: { workspaceRoot } as never,
			signal: new AbortController().signal,
			getGitToken: async () => "token",
		});
		populateFiles(workspace.repoDir, 200);
		assert.equal(existsSync(workspace.repoDir), true);

		const ticks = await countEventLoopTurns(() => workspace.cleanup());

		assert.equal(existsSync(workspace.repoDir), false);
		assert.equal(existsSync(join(workspaceRoot, workspace.id)), false);
		assert.ok(ticks > 0, `expected event loop turns during async cleanup, got ${ticks}`);
	} finally {
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});

test("RepoWorkspace.removePath removes paths asynchronously and rejects unsafe paths", async () => {
	const repoDir = mkdtempSync(join(tmpdir(), "pig-repo-ws-remove-"));
	try {
		const workspace = new RepoWorkspace({
			repoDir,
			fullName: "acme/app",
			remoteUrl: "https://example.invalid/acme/app.git",
			signal: new AbortController().signal,
			getGitToken: async () => "token",
		});

		const targetDir = join(repoDir, ".pig");
		populateFiles(targetDir, 200);
		assert.equal(existsSync(targetDir), true);

		const ticks = await countEventLoopTurns(() => workspace.removePath(".pig"));

		assert.equal(existsSync(targetDir), false);
		assert.ok(ticks > 0, `expected event loop turns during async removePath, got ${ticks}`);

		// Missing paths succeed (force: true).
		await workspace.removePath(".pig");

		// Unsafe / escaping paths reject immediately without touching the filesystem.
		await assert.rejects(() => workspace.removePath("../outside"), /Unsafe workspace path/);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
});

async function initCommitRepo(repoDir: string): Promise<string> {
	mkdirSync(repoDir, { recursive: true });
	await runGit(["init", "-q"], { cwd: repoDir });
	await runGit(["config", "user.email", "test@example.com"], { cwd: repoDir });
	await runGit(["config", "user.name", "Test"], { cwd: repoDir });
	writeFileSync(join(repoDir, "README.md"), "hello\n");
	await runGit(["add", "README.md"], { cwd: repoDir });
	await runGit(["commit", "-q", "-m", "initial"], { cwd: repoDir });
	return (await runGit(["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();
}

test("collectWorkResult refuses to follow symlinked .git/config or .git outside the checkout", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-work-artifact-symlink-"));
	try {
		// 1. Existing external INI canary targeted by .git/config symlink.
		const repoExisting = join(root, "repo-existing");
		const baseShaExisting = await initCommitRepo(repoExisting);
		const existingCanary = join(root, "existing-canary.ini");
		writeFileSync(existingCanary, "[canary]\n\tsecret = original\n");
		unlinkSync(join(repoExisting, ".git", "config"));
		symlinkSync(existingCanary, join(repoExisting, ".git", "config"));

		const wsExisting = new RepoWorkspace({
			repoDir: repoExisting,
			fullName: "acme/app",
			remoteUrl: "https://example.invalid/acme/app.git",
			signal: new AbortController().signal,
			getGitToken: async () => "token",
		});
		await assert.rejects(
			() =>
				collectWorkResult({
					workspace: wsExisting,
					brief: workBrief(),
					baseSha: baseShaExisting,
					finalText: "completed without code changes",
				}),
			/symbolic link/,
		);
		assert.equal(readFileSync(existingCanary, "utf8"), "[canary]\n\tsecret = original\n");

		// 2. Dangling .git/config symlink pointing outside the checkout.
		const repoDangling = join(root, "repo-dangling");
		const baseShaDangling = await initCommitRepo(repoDangling);
		const danglingCanary = join(root, "dangling-canary.ini");
		unlinkSync(join(repoDangling, ".git", "config"));
		symlinkSync(danglingCanary, join(repoDangling, ".git", "config"));

		const wsDangling = new RepoWorkspace({
			repoDir: repoDangling,
			fullName: "acme/app",
			remoteUrl: "https://example.invalid/acme/app.git",
			signal: new AbortController().signal,
			getGitToken: async () => "token",
		});
		await assert.rejects(
			() =>
				collectWorkResult({
					workspace: wsDangling,
					brief: workBrief(),
					baseSha: baseShaDangling,
					finalText: "completed without code changes",
				}),
			/symbolic link/,
		);
		assert.equal(existsSync(danglingCanary), false);

		// 3. Symlinked .git directory pointing outside the checkout.
		const repoSymlinkGit = join(root, "repo-symlink-git");
		const baseShaSymlinkGit = await initCommitRepo(repoSymlinkGit);
		const externalGitDir = join(root, "external-git-dir");
		renameSync(join(repoSymlinkGit, ".git"), externalGitDir);
		const originalExternalConfig = readFileSync(join(externalGitDir, "config"), "utf8");
		symlinkSync(externalGitDir, join(repoSymlinkGit, ".git"));

		const wsSymlinkGit = new RepoWorkspace({
			repoDir: repoSymlinkGit,
			fullName: "acme/app",
			remoteUrl: "https://example.invalid/acme/app.git",
			signal: new AbortController().signal,
			getGitToken: async () => "token",
		});
		await assert.rejects(
			() =>
				collectWorkResult({
					workspace: wsSymlinkGit,
					brief: workBrief(),
					baseSha: baseShaSymlinkGit,
					finalText: "completed without code changes",
				}),
			/\.git is a symbolic link/,
		);
		assert.equal(readFileSync(join(externalGitDir, "config"), "utf8"), originalExternalConfig);

		// 4. Hard-linked .git/config targeting an existing external INI canary.
		const repoHardlink = join(root, "repo-hardlink");
		const baseShaHardlink = await initCommitRepo(repoHardlink);
		const hardlinkCanary = join(root, "hardlink-canary.ini");
		const hardlinkContent = "[canary]\n\tsecret = hardlink-original\n";
		writeFileSync(hardlinkCanary, hardlinkContent);
		unlinkSync(join(repoHardlink, ".git", "config"));
		linkSync(hardlinkCanary, join(repoHardlink, ".git", "config"));

		const wsHardlink = new RepoWorkspace({
			repoDir: repoHardlink,
			fullName: "acme/app",
			remoteUrl: "https://example.invalid/acme/app.git",
			signal: new AbortController().signal,
			getGitToken: async () => "token",
		});
		await assert.rejects(
			() =>
				collectWorkResult({
					workspace: wsHardlink,
					brief: workBrief(),
					baseSha: baseShaHardlink,
					finalText: "completed without code changes",
				}),
			/hard-linked/,
		);
		assert.equal(readFileSync(hardlinkCanary, "utf8"), hardlinkContent);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("collectWorkResult refuses to delete external files through symlinked .github or .github/workflows", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-work-artifact-workflow-symlink-"));
	try {
		// 1. .github/workflows symlinked outside the checkout with staged --assume-unchanged entry.
		const repoWorkflows = join(root, "repo-workflows");
		const outsideWorkflows = join(root, "outside-workflows");
		const canaryWorkflows = join(outsideWorkflows, "canary.txt");
		mkdirSync(outsideWorkflows, { recursive: true });
		writeFileSync(canaryWorkflows, "untouched-workflows\n");
		const baseShaWorkflows = await initCommitRepo(repoWorkflows);

		const emptyBlobWorkflows = (
			await runGit(["hash-object", "-w", "/dev/null"], { cwd: repoWorkflows })
		).stdout.trim();
		await runGit(
			[
				"update-index",
				"--add",
				"--cacheinfo",
				`100644,${emptyBlobWorkflows},.github/workflows/canary.txt`,
			],
			{ cwd: repoWorkflows },
		);
		await runGit(["update-index", "--assume-unchanged", ".github/workflows/canary.txt"], {
			cwd: repoWorkflows,
		});
		mkdirSync(join(repoWorkflows, ".github"), { recursive: true });
		symlinkSync(outsideWorkflows, join(repoWorkflows, ".github", "workflows"));

		const wsWorkflows = new RepoWorkspace({
			repoDir: repoWorkflows,
			fullName: "acme/app",
			remoteUrl: "https://example.invalid/acme/app.git",
			signal: new AbortController().signal,
			getGitToken: async () => "token",
		});
		await assert.rejects(
			() =>
				collectWorkResult({
					workspace: wsWorkflows,
					brief: workBrief({ allowWorkflowChanges: false }),
					baseSha: baseShaWorkflows,
					finalText: "done",
				}),
			(error: unknown) =>
				error instanceof CheckoutPathError && /symbolic link/.test(error.message),
		);
		assert.equal(existsSync(canaryWorkflows), true);
		assert.equal(readFileSync(canaryWorkflows, "utf8"), "untouched-workflows\n");

		// 2. .github symlinked outside the checkout containing workflows/canary.txt.
		const repoGithub = join(root, "repo-github");
		const outsideGithub = join(root, "outside-github");
		const canaryGithub = join(outsideGithub, "workflows", "canary.txt");
		mkdirSync(join(outsideGithub, "workflows"), { recursive: true });
		writeFileSync(canaryGithub, "untouched-github\n");
		const baseShaGithub = await initCommitRepo(repoGithub);

		const emptyBlobGithub = (
			await runGit(["hash-object", "-w", "/dev/null"], { cwd: repoGithub })
		).stdout.trim();
		await runGit(
			[
				"update-index",
				"--add",
				"--cacheinfo",
				`100644,${emptyBlobGithub},.github/workflows/canary.txt`,
			],
			{ cwd: repoGithub },
		);
		await runGit(["update-index", "--assume-unchanged", ".github/workflows/canary.txt"], {
			cwd: repoGithub,
		});
		symlinkSync(outsideGithub, join(repoGithub, ".github"));

		const wsGithub = new RepoWorkspace({
			repoDir: repoGithub,
			fullName: "acme/app",
			remoteUrl: "https://example.invalid/acme/app.git",
			signal: new AbortController().signal,
			getGitToken: async () => "token",
		});
		await assert.rejects(
			() =>
				collectWorkResult({
					workspace: wsGithub,
					brief: workBrief({ allowWorkflowChanges: false }),
					baseSha: baseShaGithub,
					finalText: "done",
				}),
			(error: unknown) =>
				error instanceof CheckoutPathError && /symbolic link/.test(error.message),
		);
		assert.equal(existsSync(canaryGithub), true);
		assert.equal(readFileSync(canaryGithub, "utf8"), "untouched-github\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
