import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalJobWorkspace } from "../src/durable/local-workspace.ts";
import { RepoWorkspace } from "../src/durable/repo-workspace.ts";
import type { WorkBriefRequest } from "../src/durable/runner-brief.ts";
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
	resetConfigCalls: number;
}

function fakeWorkspace(options: {
	resultJson?: string | null;
	changedPaths?: string[];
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
