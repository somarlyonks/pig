import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createRegistry,
	defineTask,
	Harness,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { runDurableAgent } from "../src/durable/agent.ts";
import { JobDoc } from "../src/durable/docs.ts";
import { ModelResolutionError, resolveModel } from "../src/durable/models.ts";
import { wrapModelsWithCacheRetention } from "../src/durable/prompt-cache.ts";
import {
	buildShellEnvironment,
	createReviewTools,
	createWorkTools,
	isAllowedReviewWritePath,
	ReviewTools,
	WorkTools,
} from "../src/durable/tools.ts";
import type { Logger } from "../src/logger.ts";

function silentLogger(): Logger {
	const logger: Logger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => logger,
	};
	return logger;
}

test("resolves provider-qualified, bare, and default models", async () => {
	const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
	const models = createModels();
	models.setProvider(faux.provider);

	const bare = await resolveModel(models, "faux-1", null);
	assert.deepEqual(bare.ref, { provider: "faux", modelId: "faux-1" });
	assert.equal(bare.thinking, null);

	const qualified = await resolveModel(models, "faux/faux-1:high", null);
	assert.deepEqual(qualified.ref, { provider: "faux", modelId: "faux-1" });
	assert.equal(qualified.thinking, "high");

	const withThinking = await resolveModel(models, "faux-2", "low");
	assert.equal(withThinking.thinking, "low");

	const fallback = await resolveModel(models, null, null);
	assert.deepEqual(fallback.ref, { provider: "faux", modelId: "faux-1" });

	const fuzzy = await resolveModel(models, "faux", null);
	assert.deepEqual(fuzzy.ref, { provider: "faux", modelId: "faux-1" });
});

test("rejects unknown models and invalid thinking levels", async () => {
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	await assert.rejects(
		() => resolveModel(models, "missing-model", null),
		(error: unknown) => error instanceof ModelResolutionError && /Could not find model/.test(error.message),
	);
	await assert.rejects(
		() => resolveModel(models, "faux-1", "ultra"),
		(error: unknown) => error instanceof ModelResolutionError && /Invalid thinking level/.test(error.message),
	);
	await assert.rejects(
		() => resolveModel(models, "faux-1:ultra", null),
		(error: unknown) => error instanceof ModelResolutionError && /Could not find model/.test(error.message),
	);
});

test("memoizes resolveModel per Models instance across raw and cache-retention wrapped instances", async () => {
	const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
	const models = createModels();
	models.setProvider(faux.provider);

	let getAvailableCalls = 0;
	const originalGetAvailable = models.getAvailable.bind(models);
	models.getAvailable = async (...args) => {
		getAvailableCalls += 1;
		return originalGetAvailable(...args);
	};

	const wrappedShort = wrapModelsWithCacheRetention(models, "short");
	const wrappedLong = wrapModelsWithCacheRetention(models, "long-when-supported");

	const first = await resolveModel(models, "faux/faux-1:high", null);
	const second = await resolveModel(models, "faux/faux-1", "high");
	const third = await resolveModel(wrappedShort, "  faux/faux-1  ", "high");
	const fourth = await resolveModel(wrappedLong, "faux/faux-1:high", undefined);

	assert.equal(getAvailableCalls, 1);
	assert.deepEqual(second, first);
	assert.deepEqual(third, first);
	assert.deepEqual(fourth, first);

	// A separate wrapped-only Models instance also invokes getAvailable() only once.
	const secondModels = createModels();
	secondModels.setProvider(faux.provider);
	let wrappedOnlyCalls = 0;
	const origSecondGetAvailable = secondModels.getAvailable.bind(secondModels);
	secondModels.getAvailable = async (...args) => {
		wrappedOnlyCalls += 1;
		return origSecondGetAvailable(...args);
	};
	const wrappedOnly = wrapModelsWithCacheRetention(secondModels, "short");
	await resolveModel(wrappedOnly, "faux-1", null);
	await resolveModel(wrappedOnly, "faux-1", null);
	assert.equal(wrappedOnlyCalls, 1);

	// Explicit uncached check bypasses the memoization cache.
	await resolveModel(wrappedShort, "faux/faux-1", "high", { bypassCache: true });
	assert.equal(getAvailableCalls, 2);

	// Mutating providers via setProvider or deleteProvider invalidates cached resolutions.
	const replacement = fauxProvider({ models: [{ id: "faux-1", name: "Updated Faux" }] });
	models.setProvider(replacement.provider);
	const afterSet = await resolveModel(wrappedShort, "faux/faux-1", "high");
	assert.equal(getAvailableCalls, 3);
	assert.equal(afterSet.model.name, "Updated Faux");

	models.deleteProvider("faux");
	await assert.rejects(
		() => resolveModel(models, "faux/faux-1", "high"),
		(error: unknown) => error instanceof ModelResolutionError,
	);
	assert.equal(getAvailableCalls, 4);
});

test("builds a minimal shell environment for agent commands", () => {
	const environment = buildShellEnvironment({
		PATH: "/usr/bin",
		HOME: "/home/agent",
		PIG_GITHUB_PRIVATE_KEY: "private",
		PIG_WEBHOOK_SECRET: "secret",
		GITHUB_TOKEN: "github",
		GH_TOKEN: "gh",
		ANTHROPIC_API_KEY: "model-key",
		NPM_TOKEN: "npm",
		AWS_SECRET_ACCESS_KEY: "aws",
		CI: "false",
	});
	assert.equal(environment.PATH, "/usr/bin");
	assert.equal(environment.HOME, "/home/agent");
	assert.equal(environment.PIG_GITHUB_PRIVATE_KEY, undefined);
	assert.equal(environment.PIG_WEBHOOK_SECRET, undefined);
	assert.equal(environment.GITHUB_TOKEN, undefined);
	assert.equal(environment.GH_TOKEN, undefined);
	assert.equal(environment.ANTHROPIC_API_KEY, undefined);
	assert.equal(environment.NPM_TOKEN, undefined);
	assert.equal(environment.AWS_SECRET_ACCESS_KEY, undefined);
	assert.equal(environment.CI, "1");
	assert.equal(environment.GIT_TERMINAL_PROMPT, "0");
});

test("review jobs may write only their result file", () => {
	assert.equal(isAllowedReviewWritePath(".pig/review.json"), true);
	assert.equal(isAllowedReviewWritePath("./.pig/review.json"), true);
	assert.equal(isAllowedReviewWritePath(".pig/result.json"), false);
	assert.equal(isAllowedReviewWritePath("src/app.ts"), false);
	assert.equal(isAllowedReviewWritePath("../review.json"), false);
	assert.equal(isAllowedReviewWritePath("/tmp/review.json"), false);
	assert.equal(isAllowedReviewWritePath(".pig/../review.json"), false);
});

test("runs a durable conversation and returns the assistant answer", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "pig-agent-"));
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("the durable answer")]);
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(WorkTools);
	registry.install(ReviewTools);

	let harness: Harness;
	const logger = silentLogger();

	const Probe = defineTask<Record<string, never>, { phase: "run" }, { text: string }>({
		name: "probe.agent",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (task, runtime, context) => {
				const result = await runDurableAgent(
					{
						harness,
						jobId: String(task.id),
						taskId: task.id,
						attempt: 1,
						model: { provider: "faux", modelId: "faux-1" },
						thinking: null,
						maxTurns: 5,
						instructions: "Answer the user.",
						toolExtensions: { work: WorkTools, review: ReviewTools },
						logger,
					},
					{
						cwd: workspace,
						prompt: "Say something.",
						tools: "review",
						timeoutMs: 5_000,
						signal: runtime.signal,
					},
					context,
				);
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: { status: "completed", result: { text: result.finalText } },
					}),
					context,
				);
			},
		},
		abort: async (_task, runtime, context) =>
			runtime.commit(
				() => ({ status: "terminal", outcome: { status: "aborted" } }),
				context,
			),
	});
	registry.install({ name: "probe-agent", tasks: [Probe] });

	harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: { extensions: [] },
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspace }),
		},
		BACKGROUND_CONTEXT,
	);
	const root = await harness.root(BACKGROUND_CONTEXT);
	const id = await harness.commit(
		(tx) =>
			tx.createTask(Probe, {}, { ownership: { kind: "conversation" }, conversationId: root.id }),
		BACKGROUND_CONTEXT,
	);
	try {
		const settled = await harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(settled.state.outcome.status, "completed");
		assert.equal(
			settled.state.outcome.status === "completed" ? settled.state.outcome.result.text : "",
			"the durable answer",
		);
		const doc = await harness.snapshot(JobDoc, String(id), BACKGROUND_CONTEXT);
		assert.equal(typeof doc?.conversationId, "number");
		assert.equal(doc?.conversationAttempt, 1);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("the model runtime registers the built-in providers", async () => {
	const { createModelRuntime } = await import("../src/durable/models.ts");
	const models = createModelRuntime();
	assert.ok(
		models.getProviders().length > 10,
		"a real deployment needs the built-in provider catalog, not an empty registry",
	);
	assert.ok(models.getModels().length > 0);
});

test("scales the review turn budget with the size of the change", async () => {
	const { reviewTurnBudget } = await import("../src/jobs/handlers/review.ts");
	// A small change keeps the old default, so nothing regresses.
	assert.equal(reviewTurnBudget(0), 40);
	assert.equal(reviewTurnBudget(3), 43);
	// A large one gets room for one turn per file, up to a cap.
	assert.equal(reviewTurnBudget(70), 110);
	assert.equal(reviewTurnBudget(500), 160);
});

test("a turn-limited review explains the size and the remedy", async () => {
	const { reviewTurnLimitMessage } = await import("../src/jobs/handlers/review.ts");
	const message = reviewTurnLimitMessage(70, 110);
	assert.match(message, /70 files/);
	assert.match(message, /110-turn review budget/);
	assert.match(message, /@pig review focus on/);
});

test("attaches shared web_search and web_fetch tools to work and review extensions", async () => {
	assert.deepEqual(
		(createWorkTools().tools ?? []).map((tool) => tool.name),
		["read", "grep", "find", "write", "edit", "bash"],
	);
	assert.deepEqual(
		(createWorkTools({ apiKey: "sk-test" }).tools ?? []).map((tool) => tool.name),
		["read", "grep", "find", "write", "edit", "bash", "web_search", "web_fetch"],
	);
	assert.deepEqual(
		(createReviewTools().tools ?? []).map((tool) => tool.name),
		["read", "grep", "find", "write"],
	);
	assert.deepEqual(
		(createReviewTools({ apiKey: "sk-test" }).tools ?? []).map((tool) => tool.name),
		["read", "grep", "find", "write", "web_search", "web_fetch"],
	);
	const fetchedPaths: string[] = [];
	const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const headers = new Headers(init?.headers);
		assert.equal(headers.get("authorization"), "Bearer sk-deepseek-work");
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (url.endsWith("/v1/tools/search")) {
			fetchedPaths.push("/v1/tools/search");
			assert.equal(body.query, "subq systemone");
			return Response.json({
				results: [
					{
						title: "Make a Decision",
						url: "https://docs.subq.ai/using-the-api/make-a-decision/",
						summary: "SubQ SystemOne API reference.",
					},
				],
			});
		}
		if (url.endsWith("/v1/tools/fetch")) {
			fetchedPaths.push("/v1/tools/fetch");
			assert.equal(body.url, "https://docs.subq.ai/using-the-api/make-a-decision/");
			return Response.json({
				title: "Make a Decision",
				content: "POST /v1/systemone with model, state, and questions.",
			});
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;

	const webWorkTools = createWorkTools({ apiKey: "sk-deepseek-work", fetch: mockFetch });
	const webReviewTools = createReviewTools({ apiKey: "sk-deepseek-work", fetch: mockFetch });

	const workspace = mkdtempSync(join(tmpdir(), "pig-web-tools-"));
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("web_search", { query: "subq systemone" }),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			fauxToolCall("web_fetch", { url: "https://docs.subq.ai/using-the-api/make-a-decision/" }),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Fetched SubQ SystemOne docs successfully."),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(webWorkTools);
	registry.install(webReviewTools);

	let harness: Harness;
	const logger = silentLogger();
	const Probe = defineTask<Record<string, never>, { phase: "run" }, { text: string }>({
		name: "probe.work-web",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (task, runtime, context) => {
				const result = await runDurableAgent(
					{
						harness,
						jobId: String(task.id),
						taskId: task.id,
						attempt: 1,
						model: { provider: "faux", modelId: "faux-1" },
						thinking: null,
						maxTurns: 5,
						instructions: "Use web tools when needed.",
						toolExtensions: { work: webWorkTools, review: webReviewTools },
						logger,
					},
					{
						cwd: workspace,
						prompt: "Look up SubQ SystemOne.",
						tools: "work",
						timeoutMs: 5_000,
						signal: runtime.signal,
					},
					context,
				);
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: { status: "completed", result: { text: result.finalText } },
					}),
					context,
				);
			},
		},
		abort: async (_task, runtime, context) =>
			runtime.commit(
				() => ({ status: "terminal", outcome: { status: "aborted" } }),
				context,
			),
	});
	registry.install({ name: "probe-work-web", tasks: [Probe] });

	harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: { extensions: [] },
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspace }),
		},
		BACKGROUND_CONTEXT,
	);
	const root = await harness.root(BACKGROUND_CONTEXT);
	const id = await harness.commit(
		(tx) =>
			tx.createTask(Probe, {}, { ownership: { kind: "conversation" }, conversationId: root.id }),
		BACKGROUND_CONTEXT,
	);
	try {
		const settled = await harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(settled.state.outcome.status, "completed");
		assert.equal(
			settled.state.outcome.status === "completed" ? settled.state.outcome.result.text : "",
			"Fetched SubQ SystemOne docs successfully.",
		);
		assert.deepEqual(fetchedPaths, ["/v1/tools/search", "/v1/tools/fetch"]);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		rmSync(workspace, { recursive: true, force: true });
	}
});
