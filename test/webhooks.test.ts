import { test } from "node:test";
import assert from "node:assert/strict";
import { isAdmissionPlan, type AdmissionPlan } from "../src/jobs/admission.ts";
import { planWebhook, type WebhookPlan } from "../src/webhooks/plan.ts";
import type {
	ControlJobRequest,
	ReviewJobRequest,
	WorkJobRequest,
} from "../src/jobs/types.ts";

const REPOSITORY = {
	repository: { full_name: "acme/app" },
	installation: { id: 42 },
};

function issueCommentPayload(options: {
	number?: number;
	commentId?: number;
	body: string;
	login?: string;
	type?: string;
	isPullRequest?: boolean;
	title?: string;
}): Record<string, unknown> {
	return {
		action: "created",
		...REPOSITORY,
		issue: {
			number: options.number ?? 7,
			title: options.title ?? "Something is broken",
			body: "An issue",
			user: { login: "alice" },
			...(options.isPullRequest ? { pull_request: { url: "https://example.test/pr/7" } } : {}),
		},
		comment: {
			id: options.commentId ?? 1001,
			body: options.body,
			user: { login: options.login ?? "alice", type: options.type ?? "User" },
			author_association: "MEMBER",
		},
	};
}

function pullRequestPayload(options: {
	number?: number;
	sha?: string;
	action?: string;
	login?: string;
	type?: string;
	draft?: boolean;
}): Record<string, unknown> {
	return {
		action: options.action ?? "opened",
		...REPOSITORY,
		pull_request: {
			number: options.number ?? 5,
			title: "Add a feature",
			body: "PR body",
			draft: options.draft ?? false,
			merged: false,
			state: "open",
			user: { login: options.login ?? "alice", type: options.type ?? "User" },
			head: { sha: options.sha ?? "abc1234", ref: "feature" },
			base: { ref: "main" },
		},
	};
}

function reviewCommentPayload(options: {
	commentId?: number;
	body: string;
	login?: string;
	omitPullRequest?: boolean;
}): Record<string, unknown> {
	return {
		action: "created",
		...REPOSITORY,
		...(options.omitPullRequest
			? {}
			: {
					pull_request: {
						number: 5,
						title: "Add a feature",
						head: { sha: "abc1234", ref: "feature" },
					},
				}),
		comment: {
			id: options.commentId ?? 2001,
			body: options.body,
			path: "src/parser.ts",
			line: 12,
			user: { login: options.login ?? "bob", type: "User" },
			author_association: "COLLABORATOR",
			...(options.omitPullRequest
				? { pull_request_url: "https://api.github.com/repos/acme/app/pulls/5" }
				: {}),
		},
	};
}

function admission(plan: WebhookPlan): AdmissionPlan {
	assert.equal(plan.kind, "admit");
	if (plan.kind !== "admit") throw new Error("expected admission");
	return plan.admission;
}

test("queues one automatic review per pull request head", () => {
	const first = admission(
		planWebhook("pull_request", pullRequestPayload({}), "pig"),
	);
	assert.equal(first.jobKind, "review");
	assert.equal(first.chained, true);
	assert.equal(first.maxAttempts, 2);
	const review = first.request as ReviewJobRequest;
	assert.equal(review.auto, true);
	assert.equal(review.headSha, "abc1234");
	assert.equal(review.source.number, 5);
	assert.equal(review.actor, "alice");
	assert.equal(first.idempotencyKey, "auto-review:acme/app:5:abc1234");
});

test("a ready-for-review event has its own dedupe key", () => {
	const opened = admission(
		planWebhook("pull_request", pullRequestPayload({ action: "opened", sha: "same-sha" }), "pig"),
	);
	const ready = admission(
		planWebhook(
			"pull_request",
			pullRequestPayload({ action: "ready_for_review", sha: "same-sha" }),
			"pig",
		),
	);
	assert.notEqual(opened.idempotencyKey, ready.idempotencyKey);
});

test("ignores bot authors and non-trigger pull request actions", () => {
	assert.deepEqual(
		planWebhook("pull_request", pullRequestPayload({ login: "pig[bot]", type: "Bot" }), "pig"),
		{ kind: "ignore", reason: "own pull request" },
	);
	assert.deepEqual(
		planWebhook("pull_request", pullRequestPayload({ action: "closed" }), "pig"),
		{ kind: "ignore", reason: "action" },
	);
});

test("turns issue comments into chained work jobs", () => {
	const plan = admission(
		planWebhook("issue_comment", issueCommentPayload({ body: "@pig fix the failing tests" }), "pig"),
	);
	assert.equal(plan.jobKind, "work");
	assert.equal(plan.chained, true);
	assert.equal(plan.maxAttempts, 2);
	const request = plan.request as WorkJobRequest;
	assert.equal(request.kind, "work");
	assert.equal(request.instructions, "the failing tests");
	assert.equal(request.source.type, "issue");
	assert.equal(request.source.number, 7);
	assert.equal(request.actor, "alice");
	assert.equal(request.trigger.commentId, 1001);
	assert.equal(plan.idempotencyKey, "comment:acme/app:1001:work");
});

test("ignores comments without a mention", () => {
	assert.deepEqual(
		planWebhook("issue_comment", issueCommentPayload({ body: "no mention here" }), "pig"),
		{ kind: "ignore", reason: "no mention" },
	);
});

test("queues manual reviews only on pull requests", () => {
	const issuePlan = admission(
		planWebhook(
			"issue_comment",
			issueCommentPayload({ body: "@pig review", number: 8 }),
			"pig",
		),
	);
	const notice = issuePlan.request as ControlJobRequest;
	assert.equal(notice.kind, "control");
	assert.equal(notice.action, "notice");
	assert.match(notice.message ?? "", /pull requests/);
	assert.equal(issuePlan.chained, false);

	const prPlan = admission(
		planWebhook(
			"issue_comment",
			issueCommentPayload({ body: "@pig review security", number: 5, isPullRequest: true }),
			"pig",
		),
	);
	const review = prPlan.request as ReviewJobRequest;
	assert.equal(review.auto, false);
	assert.equal(review.focus, "security");
	assert.equal(prPlan.chained, true);
});

test("queues cancellation without touching jobs in the planner", () => {
	const plan = admission(
		planWebhook("issue_comment", issueCommentPayload({ body: "@pig cancel" }), "pig"),
	);
	assert.equal(plan.jobKind, "control");
	assert.equal((plan.request as ControlJobRequest).action, "cancel");
	assert.equal(plan.chained, false);
	assert.equal(plan.maxAttempts, 1);
});

test("defers an unrecognised command to non-blocking intent resolution", () => {
	const plan = admission(
		planWebhook("issue_comment", issueCommentPayload({ body: "@pig release banana" }), "pig"),
	);
	assert.equal(plan.jobKind, "intent");
	assert.equal(plan.chained, false);
	assert.equal(plan.request.kind, "intent");
	assert.equal(plan.request.kind === "intent" ? plan.request.text : null, "release banana");
	assert.equal(
		plan.request.kind === "intent" ? plan.request.threadBody : null,
		"An issue",
	);
});

test("handles inline review comments with file and line context", () => {
	const plan = admission(
		planWebhook(
			"pull_request_review_comment",
			reviewCommentPayload({ body: "@pig fix this off-by-one" }),
			"pig",
		),
	);
	assert.equal(plan.jobKind, "work");
	const request = plan.request as WorkJobRequest;
	assert.equal(request.kind, "work");
	assert.equal(request.source.type, "pull_request");
	assert.equal(request.source.number, 5);
	assert.equal(request.trigger.reviewComment?.path, "src/parser.ts");
	assert.equal(request.trigger.reviewComment?.line, 12);
	assert.equal(request.instructions, "this off-by-one");
});

test("falls back to the review comment's pull request URL", () => {
	const plan = admission(
		planWebhook(
			"pull_request_review_comment",
			reviewCommentPayload({ body: "@pig fix this", omitPullRequest: true }),
			"pig",
		),
	);
	assert.equal(plan.request.kind, "work");
	assert.equal(plan.request.source.number, 5);
});

test("ignores commands from logins outside the allowlist", () => {
	const mention = "@pig cancel";
	const allowed = planWebhook(
		"issue_comment",
		issueCommentPayload({ body: mention, login: "alice" }),
		"pig",
		Date.now(),
		["alice"],
	);
	assert.equal(allowed.kind, "admit");

	const blocked = planWebhook(
		"issue_comment",
		issueCommentPayload({ body: mention, login: "mallory" }),
		"pig",
		Date.now(),
		["alice"],
	);
	assert.deepEqual(blocked, { kind: "ignore", reason: "actor not allowed" });

	const caseInsensitive = planWebhook(
		"issue_comment",
		issueCommentPayload({ body: mention, login: "ALICE" }),
		"pig",
		Date.now(),
		["alice"],
	);
	assert.equal(caseInsensitive.kind, "admit");

	const unrestricted = planWebhook(
		"issue_comment",
		issueCommentPayload({ body: mention, login: "mallory" }),
		"pig",
		Date.now(),
		[],
	);
	assert.equal(unrestricted.kind, "admit");
});

test("ignores automatic reviews for authors outside the allowlist", () => {
	const payload = {
		action: "opened",
		...REPOSITORY,
		pull_request: {
			number: 5,
			title: "Add app",
			head: { sha: "abc123" },
			user: { login: "mallory", type: "User" },
		},
	};
	assert.deepEqual(
		planWebhook("pull_request", payload, "pig", Date.now(), ["alice"]),
		{ kind: "ignore", reason: "actor not allowed" },
	);
	assert.equal(
		planWebhook("pull_request", payload, "pig", Date.now(), ["alice", "mallory"]).kind,
		"admit",
	);
});

test("allows automatic PR reviews only for external bots explicitly listed in allowedActors, while blocking bot comments and own PRs", () => {
	const stitchPr = pullRequestPayload({ login: "google-labs-stitch[bot]", type: "Bot" });
	const otherBotPr = pullRequestPayload({ login: "dependabot[bot]", type: "Bot" });
	const ownBotPr = pullRequestPayload({ login: "pig[bot]", type: "Bot" });

	// Empty allowlist never admits bot-authored PRs (including `[bot]` logins without user.type).
	assert.deepEqual(
		planWebhook("pull_request", stitchPr, "pig", Date.now(), []),
		{ kind: "ignore", reason: "bot author" },
	);
	const stitchWithoutType = pullRequestPayload({ login: "google-labs-stitch[bot]", type: "" });
	assert.deepEqual(
		planWebhook("pull_request", stitchWithoutType, "pig", Date.now(), []),
		{ kind: "ignore", reason: "bot author" },
	);

	// Non-listed bot is ignored even when allowlist is configured.
	assert.deepEqual(
		planWebhook("pull_request", otherBotPr, "pig", Date.now(), [
			"alice",
			"google-labs-stitch[bot]",
		]),
		{ kind: "ignore", reason: "bot author" },
	);

	// Explicitly listed external bot triggers automatic review (case-insensitive).
	const admitted = admission(
		planWebhook("pull_request", stitchPr, "pig", Date.now(), [
			"alice",
			"Google-Labs-Stitch[bot]",
		]),
	);
	assert.equal(admitted.jobKind, "review");
	assert.equal(admitted.request.kind, "review");
	if (admitted.request.kind === "review") {
		assert.equal(admitted.request.auto, true);
		assert.equal(admitted.request.actor, "google-labs-stitch[bot]");
	}

	// PiG's own PR is always ignored even if explicitly listed.
	assert.deepEqual(
		planWebhook("pull_request", ownBotPr, "pig", Date.now(), ["alice", "pig[bot]"]),
		{ kind: "ignore", reason: "own pull request" },
	);

	// Comments from an allowlisted external bot are still ignored to prevent bot command loops.
	assert.deepEqual(
		planWebhook(
			"issue_comment",
			issueCommentPayload({
				login: "google-labs-stitch[bot]",
				type: "Bot",
				body: "@pig fix the tests",
			}),
			"pig",
			Date.now(),
			["alice", "google-labs-stitch[bot]"],
		),
		{ kind: "ignore", reason: "bot author" },
	);
});

test("admits a repository under its canonical key whatever the payload spells", () => {
	// A webhook carries GitHub's canonical `full_name`, but the same repository can
	// also be claimed by a console or a runner with a different spelling; one
	// canonical key is what keeps those from splitting into two sets of state.
	const plan = planWebhook(
		"issue_comment",
		{
			...issueCommentPayload({ body: "@pig help" }),
			repository: { full_name: "Acme/APP" },
		},
		"pig",
		Date.now(),
		[],
		["acme/app"],
	);
	assert.equal(plan.kind, "admit");
	if (plan.kind !== "admit") return;
	assert.equal(plan.admission.repo, "acme/app");
	assert.match(plan.admission.idempotencyKey, /acme\/app/);
});

test("ignores a repository this instance does not serve", () => {
	const served = ["acme/app"];
	const mine = planWebhook(
		"issue_comment",
		issueCommentPayload({ body: "@pig help" }),
		"pig",
		Date.now(),
		[],
		served,
	);
	assert.equal(mine.kind, "admit");

	const other = planWebhook(
		"issue_comment",
		{ ...issueCommentPayload({ body: "@pig help" }), repository: { full_name: "acme/other" } },
		"pig",
		Date.now(),
		[],
		served,
	);
	assert.deepEqual(other, { kind: "ignore", reason: "repo not served" });

	// no claim means every repository the installation covers
	const unrestricted = planWebhook(
		"issue_comment",
		{ ...issueCommentPayload({ body: "@pig help" }), repository: { full_name: "acme/other" } },
		"pig",
		Date.now(),
		[],
		[],
	);
	assert.equal(unrestricted.kind, "admit");
});

test("isAdmissionPlan accepts valid plans for all job kinds and rejects malformed source, trigger, and per-kind request payloads", () => {
	const workPlan = admission(
		planWebhook("issue_comment", issueCommentPayload({ body: "@pig fix the failing tests" }), "pig"),
	);
	const reviewCommentWorkPlan = admission(
		planWebhook(
			"pull_request_review_comment",
			reviewCommentPayload({ body: "@pig fix this off-by-one" }),
			"pig",
		),
	);
	const reviewPlan = admission(
		planWebhook("pull_request", pullRequestPayload({}), "pig"),
	);
	const controlPlan = admission(
		planWebhook("issue_comment", issueCommentPayload({ body: "@pig cancel" }), "pig"),
	);
	const intentPlan = admission(
		planWebhook("issue_comment", issueCommentPayload({ body: "@pig release banana" }), "pig"),
	);

	// All planner outputs and valid anchor/optional field combinations pass.
	assert.equal(isAdmissionPlan(workPlan), true);
	assert.equal(isAdmissionPlan(reviewCommentWorkPlan), true);
	assert.equal(isAdmissionPlan(reviewPlan), true);
	assert.equal(isAdmissionPlan(controlPlan), true);
	assert.equal(isAdmissionPlan(intentPlan), true);

	// Work with generated anchor and reviewComment.line === null.
	assert.equal(
		isAdmissionPlan({
			...workPlan,
			request: {
				...workPlan.request,
				origin: "console",
				source: { type: "generated", number: null, title: "New task" },
				trigger: {
					...workPlan.request.trigger,
					reviewComment: { id: 9, path: "a.ts", line: null, body: "note" },
				},
			},
		}),
		true,
	);
	// Control with repository anchor.
	assert.equal(
		isAdmissionPlan({
			...controlPlan,
			request: {
				...controlPlan.request,
				source: { type: "repository", number: null, title: null },
			},
		}),
		true,
	);
	// Intent with threadBody omitted and threadBody === null.
	const { threadBody: _omitted, ...intentWithoutThreadBody } = intentPlan.request as unknown as Record<
		string,
		unknown
	>;
	assert.equal(
		isAdmissionPlan({ ...intentPlan, request: intentWithoutThreadBody }),
		true,
	);
	assert.equal(
		isAdmissionPlan({ ...intentPlan, request: { ...intentPlan.request, threadBody: null } }),
		true,
	);

	const malformedCases: Array<{ name: string; value: unknown }> = [
		// Malformed trigger
		{
			name: "trigger missing fields",
			value: { ...workPlan, request: { ...workPlan.request, trigger: {} } },
		},
		{
			name: "trigger.commentId non-integer",
			value: {
				...workPlan,
				request: { ...workPlan.request, trigger: { ...workPlan.request.trigger, commentId: 1.5 } },
			},
		},
		{
			name: "trigger.commentBody non-string",
			value: {
				...workPlan,
				request: { ...workPlan.request, trigger: { ...workPlan.request.trigger, commentBody: 42 } },
			},
		},
		{
			name: "trigger.commentAuthor non-string",
			value: {
				...workPlan,
				request: {
					...workPlan.request,
					trigger: { ...workPlan.request.trigger, commentAuthor: false },
				},
			},
		},
		{
			name: "trigger.reviewComment missing body",
			value: {
				...reviewCommentWorkPlan,
				request: {
					...reviewCommentWorkPlan.request,
					trigger: {
						...reviewCommentWorkPlan.request.trigger,
						reviewComment: { id: 1, path: "a.ts", line: 10 },
					},
				},
			},
		},
		{
			name: "trigger.reviewComment non-integer line",
			value: {
				...reviewCommentWorkPlan,
				request: {
					...reviewCommentWorkPlan.request,
					trigger: {
						...reviewCommentWorkPlan.request.trigger,
						reviewComment: { id: 1, path: "a.ts", line: 10.5, body: "hi" },
					},
				},
			},
		},
		{
			name: "trigger.reviewComment non-integer id",
			value: {
				...reviewCommentWorkPlan,
				request: {
					...reviewCommentWorkPlan.request,
					trigger: {
						...reviewCommentWorkPlan.request.trigger,
						reviewComment: { id: "1", path: "a.ts", line: 10, body: "hi" },
					},
				},
			},
		},
		// Malformed source
		{
			name: "issue source missing number",
			value: {
				...workPlan,
				request: { ...workPlan.request, source: { type: "issue", title: "hi" } },
			},
		},
		{
			name: "issue source non-integer number",
			value: {
				...workPlan,
				request: { ...workPlan.request, source: { type: "issue", number: 7.5, title: "hi" } },
			},
		},
		{
			name: "pull_request source non-string title",
			value: {
				...reviewPlan,
				request: { ...reviewPlan.request, source: { type: "pull_request", number: 5, title: 123 } },
			},
		},
		{
			name: "generated source with non-null number",
			value: {
				...workPlan,
				request: { ...workPlan.request, source: { type: "generated", number: 1, title: null } },
			},
		},
		{
			name: "repository source with non-null title",
			value: {
				...controlPlan,
				request: { ...controlPlan.request, source: { type: "repository", number: null, title: "x" } },
			},
		},
		{
			name: "repository source with non-null number",
			value: {
				...controlPlan,
				request: { ...controlPlan.request, source: { type: "repository", number: 1, title: null } },
			},
		},
		// Malformed work request
		{
			name: "work request with repository source",
			value: {
				...workPlan,
				request: { ...workPlan.request, source: { type: "repository", number: null, title: null } },
			},
		},
		{
			name: "work request with invalid target",
			value: { ...workPlan, request: { ...workPlan.request, target: "branch" } },
		},
		{
			name: "work request missing instructions",
			value: { ...workPlan, request: { ...workPlan.request, instructions: undefined } },
		},
		// Malformed review request
		{
			name: "review request with issue source",
			value: {
				...reviewPlan,
				request: { ...reviewPlan.request, source: { type: "issue", number: 5, title: null } },
			},
		},
		{
			name: "review request with non-boolean auto",
			value: { ...reviewPlan, request: { ...reviewPlan.request, auto: "true" } },
		},
		{
			name: "review request with non-string headSha",
			value: { ...reviewPlan, request: { ...reviewPlan.request, headSha: 123 } },
		},
		{
			name: "review request with undefined focus",
			value: { ...reviewPlan, request: { ...reviewPlan.request, focus: undefined } },
		},
		// Malformed control request
		{
			name: "control request with invalid action",
			value: { ...controlPlan, request: { ...controlPlan.request, action: "restart" } },
		},
		{
			name: "control request with undefined message",
			value: { ...controlPlan, request: { ...controlPlan.request, message: undefined } },
		},
		// Malformed intent request
		{
			name: "intent request with generated source",
			value: {
				...intentPlan,
				request: { ...intentPlan.request, source: { type: "generated", number: null, title: null } },
			},
		},
		{
			name: "intent request missing text",
			value: { ...intentPlan, request: { ...intentPlan.request, text: undefined } },
		},
		{
			name: "intent request with non-string threadBody",
			value: { ...intentPlan, request: { ...intentPlan.request, threadBody: 123 } },
		},
	];

	for (const tc of malformedCases) {
		assert.equal(isAdmissionPlan(tc.value), false, `expected isAdmissionPlan to reject ${tc.name}`);
	}
});
