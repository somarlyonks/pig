import { test } from "node:test";
import assert from "node:assert/strict";
import {
	buildSubqDecisionRequest,
	classifyWithSubq,
	interpretSubqDecision,
	resolveGatewayDecisionEndpoint,
} from "../src/agent/decision.ts";
import { intentFromCheckpoint } from "../src/durable/intent-step.ts";
import { PermanentJobError, TransientJobError } from "../src/jobs/errors.ts";
import type { ModelGatewayConfig } from "../src/durable/model-gateway.ts";

const GATEWAY: ModelGatewayConfig = {
	baseUrl: "https://gateway.example.com/v1",
	apiKey: "sk-gateway-test",
	models: [
		{
			id: "opendesign/deepseek-v4.1-flash",
			alias: null,
			name: null,
			reasoning: null,
			input: null,
			contextWindow: null,
			maxTokens: null,
			cost: null,
		},
	],
};

test("resolves a gateway decision model into a SystemOne endpoint", () => {
	const endpoint = resolveGatewayDecisionEndpoint("gateway/subq/subq-snap-1.3", GATEWAY);
	assert.deepEqual(endpoint, {
		baseUrl: "https://gateway.example.com/v1",
		apiKey: "sk-gateway-test",
		model: "subq/subq-snap-1.3",
	});
	assert.equal(resolveGatewayDecisionEndpoint(undefined, GATEWAY), null);
	assert.equal(resolveGatewayDecisionEndpoint("gateway/subq/subq-snap-1.3", null), null);
	assert.equal(resolveGatewayDecisionEndpoint("anthropic/claude-sonnet-4-5", GATEWAY), null);
});

test("builds a SubQ SystemOne request with thread body and inline review context", () => {
	const request = buildSubqDecisionRequest({
		model: "subq/subq-snap-1.3",
		text: "please fix this null check",
		context: {
			repo: "acme/app",
			source: { type: "pull_request", number: 42, title: "Refactor auth" },
			author: "alice",
			appSlug: "pig",
			threadBody: "This PR cleans up token validation.",
			reviewComment: { path: "src/auth.ts", line: 88 },
		},
	}) as {
		model: string;
		state: {
			repository: string;
			thread: { type: string; number: number; title: string; body?: string };
			comment: {
				author: string;
				bot_mention: string;
				text: string;
				inline_review_context?: { path: string; line: number | null };
			};
		};
		questions: Record<string, { type: string }>;
	};

	assert.equal(request.model, "subq/subq-snap-1.3");
	assert.equal(request.state.repository, "acme/app");
	assert.equal(request.state.thread.body, "This PR cleans up token validation.");
	assert.deepEqual(request.state.comment.inline_review_context, {
		path: "src/auth.ts",
		line: 88,
	});
	assert.equal(request.questions["intent"]?.type, "choice");
	assert.equal(request.questions["needs_code_change"]?.type, "noul");
});

test("interprets SubQ decision answers and enforces safety gates", () => {
	assert.equal(
		interpretSubqDecision(
			{
				answers: {
					intent: {
						choice: "work",
						confidence: 0.91,
						probabilities: { work: 0.91, reply: 0.09 },
					},
					needs_code_change: { noul: 0.88 },
				},
			},
			"add tests for login",
		).kind,
		"work",
	);

	// Low noul gate downgrades work to reply.
	assert.equal(
		interpretSubqDecision(
			{
				answers: {
					intent: { choice: "work", confidence: 0.8 },
					needs_code_change: { noul: 0.3 },
				},
			},
			"maybe we should think about refactoring someday",
		).kind,
		"reply",
	);

	// Low choice confidence downgrades work or cancel to reply.
	assert.equal(
		interpretSubqDecision(
			{
				answers: {
					intent: { choice: "work", confidence: 0.4 },
					needs_code_change: { noul: 0.9 },
				},
			},
			"do the thing",
		).kind,
		"reply",
	);
	assert.equal(
		interpretSubqDecision(
			{
				answers: {
					intent: { choice: "cancel", confidence: 0.35 },
				},
			},
			"hold on",
		).kind,
		"reply",
	);

	// Confident review, cancel, and help pass through.
	assert.equal(
		interpretSubqDecision(
			{ answers: { intent: { choice: "review", confidence: 0.87 } } },
			"take a look at security",
		).kind,
		"review",
	);
	assert.equal(
		interpretSubqDecision(
			{ answers: { intent: { choice: "cancel", confidence: 0.94 } } },
			"stop the running job",
		).kind,
		"cancel",
	);
	assert.equal(
		interpretSubqDecision(
			{ answers: { intent: { choice: "help", confidence: 0.9 } } },
			"what commands do you support?",
		).kind,
		"help",
	);

	// Malformed payload always falls back safely to reply.
	assert.equal(interpretSubqDecision({ unexpected: true }, "hi").kind, "reply");
});

test("classifyWithSubq posts to /systemone and classifies HTTP errors", async () => {
	let seenUrl = "";
	let seenAuth = "";
	let seenBody: Record<string, unknown> | null = null;
	const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
		seenUrl = String(input);
		const headers = new Headers(init?.headers);
		seenAuth = headers.get("authorization") ?? "";
		seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return Response.json({
			answers: {
				intent: { choice: "cancel", confidence: 0.96 },
				needs_code_change: { noul: 0.02 },
			},
		});
	}) as typeof globalThis.fetch;

	const endpoint = resolveGatewayDecisionEndpoint(
		"gateway/subq/subq-snap-1.3",
		GATEWAY,
		okFetch,
	);
	assert.ok(endpoint);

	const result = await classifyWithSubq(endpoint, {
		text: "please stop now",
		context: {
			repo: "acme/app",
			source: { type: "issue", number: 7, title: "Bug" },
			author: "alice",
			appSlug: "pig",
		},
	});
	assert.equal(seenUrl, "https://gateway.example.com/v1/systemone");
	assert.equal(seenAuth, "Bearer sk-gateway-test");
	assert.equal(seenBody?.["model"], "subq/subq-snap-1.3");
	assert.equal(result.kind, "cancel");
	assert.equal(result.confidence, 0.96);

	const retryableEndpoint = resolveGatewayDecisionEndpoint(
		"gateway/subq/subq-snap-1.3",
		GATEWAY,
		(async () => new Response("rate limited", { status: 429 })) as typeof globalThis.fetch,
	);
	assert.ok(retryableEndpoint);
	await assert.rejects(
		() =>
			classifyWithSubq(retryableEndpoint, {
				text: "fix it",
				context: {
					repo: "acme/app",
					source: { type: "issue", number: 7, title: "Bug" },
					author: "alice",
					appSlug: "pig",
				},
			}),
		(error: unknown) => error instanceof TransientJobError,
	);

	const permanentEndpoint = resolveGatewayDecisionEndpoint(
		"gateway/subq/subq-snap-1.3",
		GATEWAY,
		(async () => new Response("bad key", { status: 401 })) as typeof globalThis.fetch,
	);
	assert.ok(permanentEndpoint);
	await assert.rejects(
		() =>
			classifyWithSubq(permanentEndpoint, {
				text: "fix it",
				context: {
					repo: "acme/app",
					source: { type: "issue", number: 7, title: "Bug" },
					author: "alice",
					appSlug: "pig",
				},
			}),
		(error: unknown) => error instanceof PermanentJobError,
	);
});

test("intentFromCheckpoint restores cached resolved intents without downgrading them", () => {
	assert.deepEqual(intentFromCheckpoint({ kind: "work", instructions: "add tests" }), {
		kind: "work",
		instructions: "add tests",
	});
	assert.deepEqual(intentFromCheckpoint({ kind: "review", focus: "auth" }), {
		kind: "review",
		focus: "auth",
	});
	assert.deepEqual(intentFromCheckpoint({ kind: "cancel" }), { kind: "cancel" });
	assert.deepEqual(intentFromCheckpoint({ kind: "help" }), { kind: "help" });
	assert.deepEqual(intentFromCheckpoint({ kind: "reply", text: "Hello" }), {
		kind: "reply",
		text: "Hello",
	});
	assert.equal(intentFromCheckpoint(null), null);
});
