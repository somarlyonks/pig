import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubClient } from "../src/github/app.ts";
import { briefIdFor, buildBriefBase, fetchPullRequestDiff } from "../src/jobs/brief.ts";
import { TransientJobError } from "../src/jobs/errors.ts";

const EMPTY_DIFF_MESSAGE = "GitHub returned an empty diff for this pull request.";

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
			error.message === EMPTY_DIFF_MESSAGE,
	);

	await assert.rejects(
		() =>
			fetchPullRequestDiff(
				makeOctokit({ unexpected: true }),
				{ owner: "acme", name: "widget" },
				17,
				{
					onEmpty: (message) => new TransientJobError(message),
				},
			),
		(error: unknown) =>
			error instanceof TransientJobError && error.message === EMPTY_DIFF_MESSAGE,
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
