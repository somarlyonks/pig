import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubClient } from "../src/github/app.ts";
import { briefIdFor, buildBriefBase } from "../src/jobs/brief.ts";
import { PermanentJobError, TransientJobError } from "../src/jobs/errors.ts";
import {
	EMPTY_PULL_REQUEST_DIFF_MESSAGE,
	assertPullRequestOpen,
	fetchPullRequestDiff,
	isPullRequestOpen,
	settleCall,
	unwrapSettled,
} from "../src/jobs/plumbing.ts";
import { readEnum, readNumber, readString, readStringArray } from "../src/json.ts";

test("settleCall and unwrapSettled capture resolved values, async rejections, and synchronous throws", async () => {
	const resolved = settleCall(async () => 42);
	assert.equal(await unwrapSettled(resolved), 42);

	const boom = new Error("async failure");
	const rejected = settleCall(async () => {
		throw boom;
	});
	await assert.rejects(() => unwrapSettled(rejected), (error: unknown) => error === boom);

	const syncBoom = new Error("sync failure");
	const syncThrown = settleCall(() => {
		throw syncBoom;
	});
	await assert.rejects(() => unwrapSettled(syncThrown), (error: unknown) => error === syncBoom);
});

test("settleCall preserves full settlement and deterministic unwrap precedence", async () => {
	const events: string[] = [];
	const firstError = new PermanentJobError("first");
	const secondError = new TransientJobError("second");

	const first = settleCall(async () => {
		await new Promise((resolve) => setTimeout(resolve, 15));
		events.push("first-settled");
		throw firstError;
	});
	const second = settleCall(async () => {
		events.push("second-settled");
		throw secondError;
	});

	await Promise.all([first, second]);
	assert.deepEqual(events, ["second-settled", "first-settled"]);
	await assert.rejects(() => unwrapSettled(first), (error: unknown) => error === firstError);
});

test("fetchPullRequestDiff requests raw diff media type and guards empty responses", async () => {
	const requests: { route: string; params: Record<string, unknown> }[] = [];
	const makeOctokit = (data: unknown): GitHubClient =>
		({
			request: async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				return { data };
			},
		}) as unknown as GitHubClient;

	const diff = await fetchPullRequestDiff(
		makeOctokit("diff --git a/a.ts b/a.ts\n"),
		{ owner: "acme", name: "widget" },
		17,
	);
	assert.equal(diff, "diff --git a/a.ts b/a.ts\n");
	assert.deepEqual(requests, [
		{
			route: "GET /repos/{owner}/{repo}/pulls/{pull_number}",
			params: {
				owner: "acme",
				repo: "widget",
				pull_number: 17,
				headers: { accept: "application/vnd.github.diff" },
			},
		},
	]);

	await assert.rejects(
		() => fetchPullRequestDiff(makeOctokit(""), { owner: "acme", name: "widget" }, 17),
		(error: unknown) =>
			error instanceof Error &&
			!(error instanceof TransientJobError) &&
			error.message === EMPTY_PULL_REQUEST_DIFF_MESSAGE,
	);

	await assert.rejects(
		() =>
			fetchPullRequestDiff(makeOctokit({ unexpected: true }), { owner: "acme", name: "widget" }, 17, {
				onEmpty: (message) => new TransientJobError(message),
			}),
		(error: unknown) =>
			error instanceof TransientJobError && error.message === EMPTY_PULL_REQUEST_DIFF_MESSAGE,
	);
});

test("isPullRequestOpen and assertPullRequestOpen reject closed or merged pull requests", () => {
	assert.equal(isPullRequestOpen({ state: "open", merged: false }), true);
	assert.equal(isPullRequestOpen({ state: "open", merged: null }), true);
	assert.equal(isPullRequestOpen({ state: "open" }), true);
	assert.equal(isPullRequestOpen({ state: "closed", merged: false }), false);
	assert.equal(isPullRequestOpen({ state: "open", merged: true }), false);

	assert.doesNotThrow(() => assertPullRequestOpen({ state: "open", merged: false }));
	assert.throws(
		() => assertPullRequestOpen({ state: "closed", merged: false }),
		(error: unknown) =>
			error instanceof PermanentJobError &&
			error.message === "This pull request is closed or merged.",
	);
	assert.throws(
		() => assertPullRequestOpen({ state: "open", merged: true }, "Custom merged error."),
		(error: unknown) =>
			error instanceof PermanentJobError && error.message === "Custom merged error.",
	);
});

test("buildBriefBase populates all eight shared fields and keys briefId by admitted job.repo", () => {
	const model = {
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet",
		api: "anthropic-messages",
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
		thinking: null,
	};
	const base = buildBriefBase(
		{
			job: {
				id: "job-123",
				installationId: 1,
				repo: "acme/widget",
				kind: "work",
				attempts: 2,
				maxAttempts: 3,
				createdAt: 1_700_000_000_000,
			},
			repoInfo: {
				owner: "Acme",
				name: "Widget",
				fullName: "Acme/Widget",
				defaultBranch: "main",
				archived: false,
			},
			settings: {
				model: null,
				thinking: null,
				timeoutMs: 90_000,
			},
			brief: {
				remoteUrl: "https://github.com/Acme/Widget.git",
				model,
				reviewInstructions: "",
				workInstructions: "",
				reviewDiff: "checkout-file",
				runReviewBrief: async () => {
					throw new Error("unused");
				},
				runWorkBrief: async () => {
					throw new Error("unused");
				},
			},
		},
		"ghs_token",
	);

	assert.deepEqual(base, {
		briefId: briefIdFor("acme/widget", "job-123", 2),
		jobId: "job-123",
		repo: "Acme/Widget",
		attempt: 2,
		remoteUrl: "https://github.com/Acme/Widget.git",
		gitToken: "ghs_token",
		timeoutMs: 90_000,
		model,
	});
});

test("json record readers narrow strings, numbers, string arrays, and enums safely", () => {
	const record: Record<string, unknown> = {
		str: "hello",
		emptyStr: "",
		num: 0,
		wrongNum: "123",
		list: ["a", 2, "b", null],
		notList: "a",
		status: "pushed",
		badStatus: "unknown",
	};

	assert.equal(readString(record, "str"), "hello");
	assert.equal(readString(record, "emptyStr"), "");
	assert.equal(readString(record, "num"), undefined);
	assert.equal(readString(record, "missing"), undefined);

	assert.equal(readNumber(record, "num"), 0);
	assert.equal(readNumber(record, "wrongNum"), undefined);
	assert.equal(readNumber(record, "missing"), undefined);

	assert.deepEqual(readStringArray(record, "list"), ["a", "b"]);
	assert.equal(readStringArray(record, "notList"), undefined);
	assert.equal(readStringArray(record, "missing"), undefined);

	assert.equal(readEnum(record, "status", ["no_changes", "pushed"] as const), "pushed");
	assert.equal(readEnum(record, "badStatus", ["no_changes", "pushed"] as const), undefined);
	assert.equal(readEnum(record, "num", ["no_changes", "pushed"] as const), undefined);
});
