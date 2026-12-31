import { test } from "node:test";
import assert from "node:assert/strict";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createReviewTools } from "../src/durable/tools.ts";
import type { BriefModelSpec } from "../src/durable/runner-brief.ts";
import { SecretMasker } from "../src/secrets.ts";
import { BriefSlotSemaphore, resolveMaxConcurrentBriefs } from "../src/runner/concurrency.ts";
import {
	ensureProxiedProvider,
	literalProxyAuth,
	modelFromSpec,
} from "../src/runner/model-proxy.ts";
import {
	createRunnerReviewTools,
	createSandboxBashTool,
	createSubmitReviewTool,
} from "../src/runner/tools.ts";

const SAMPLE_SPEC: BriefModelSpec = {
	id: "gpt-4o-mini",
	name: "GPT-4o Mini",
	api: "openai-completions",
	provider: "openai",
	reasoning: false,
	input: ["text"],
	cost: { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 16_384,
	thinking: null,
};

test("createReviewTools supports custom name, extraTools, and read-only allowWrite=false", () => {
	const submitReview = createSubmitReviewTool();
	const secrets = new SecretMasker(["super-secret-value"]);

	const hostDefault = createReviewTools();
	assert.equal(hostDefault.name, "pig.review-tools");
	assert.deepEqual(
		(hostDefault.tools ?? []).map((t) => t.name),
		["read", "grep", "find", "write"],
	);
	assert.equal(hostDefault.hooks?.length, 1);

	const readOnlyNoSecrets = createReviewTools({
		name: "pig.custom-readonly-review",
		allowWrite: false,
		extraTools: [submitReview],
	});
	assert.equal(readOnlyNoSecrets.name, "pig.custom-readonly-review");
	assert.deepEqual(
		(readOnlyNoSecrets.tools ?? []).map((t) => t.name),
		["read", "grep", "find", "submit_review"],
	);
	assert.equal(readOnlyNoSecrets.hooks, undefined);

	const runnerHost = createRunnerReviewTools(secrets, submitReview);
	assert.equal(runnerHost.name, "pig.runner-review-tools");
	assert.deepEqual(
		(runnerHost.tools ?? []).map((t) => t.name),
		["read", "grep", "find", "write", "git_diff", "submit_review"],
	);
	assert.equal(runnerHost.hooks?.length, 2);

	const sandboxBash = createSandboxBashTool(() => undefined);
	const runnerSandbox = createRunnerReviewTools(secrets, submitReview, sandboxBash);
	assert.equal(runnerSandbox.name, "pig.runner-sandbox-review-tools");
	assert.deepEqual(
		(runnerSandbox.tools ?? []).map((t) => t.name),
		["read", "grep", "find", "git_diff", "bash", "submit_review"],
	);
	assert.equal(runnerSandbox.hooks?.length, 1);
});

test("model-proxy helpers route provider requests through Worker proxy with runner token", async () => {
	const auth = literalProxyAuth("runner-token-123");
	const resolved = await auth.resolve({} as never);
	assert.deepEqual(resolved, {
		auth: { apiKey: "runner-token-123" },
		source: "worker model proxy",
	});

	const mapped = modelFromSpec(SAMPLE_SPEC, "https://pig.example.com/api/runner/model-proxy/openai");
	assert.equal(mapped.id, "gpt-4o-mini");
	assert.equal(mapped.baseUrl, "https://pig.example.com/api/runner/model-proxy/openai");
	assert.notEqual(mapped.input, SAMPLE_SPEC.input);

	const models = createModels();
	models.setProvider(
		createProvider({
			id: "openai",
			name: "OpenAI",
			baseUrl: "https://api.openai.com/v1",
			auth: {},
			models: [
				modelFromSpec(
					{ ...SAMPLE_SPEC, id: "gpt-4o", name: "GPT-4o" },
					"https://api.openai.com/v1",
				),
			],
			api: openAICompletionsApi(),
		}),
	);

	ensureProxiedProvider(models, SAMPLE_SPEC, "https://pig.example.com///", "runner-token-123");
	const provider = models.getProvider("openai");
	assert.ok(provider);
	const expectedBaseUrl = "https://pig.example.com/api/runner/model-proxy/openai";
	assert.equal(provider.baseUrl, expectedBaseUrl);
	assert.deepEqual(
		provider.getModels().map((m) => [m.id, m.baseUrl]),
		[
			["gpt-4o-mini", expectedBaseUrl],
			["gpt-4o", expectedBaseUrl],
		],
	);
	const providerAuth = await provider.auth?.apiKey?.resolve({} as never);
	assert.deepEqual(providerAuth, {
		auth: { apiKey: "runner-token-123" },
		source: "worker model proxy",
	});
});

test("resolveMaxConcurrentBriefs and BriefSlotSemaphore enforce limits and abort waiters cleanly", async () => {
	const previous = process.env.PIG_RUNNER_MAX_BRIEFS;
	try {
		delete process.env.PIG_RUNNER_MAX_BRIEFS;
		assert.equal(resolveMaxConcurrentBriefs(undefined), 5);
		assert.equal(resolveMaxConcurrentBriefs(2), 2);
		assert.equal(resolveMaxConcurrentBriefs(0), 5);

		process.env.PIG_RUNNER_MAX_BRIEFS = "7";
		assert.equal(resolveMaxConcurrentBriefs(undefined), 7);
		assert.equal(resolveMaxConcurrentBriefs(3), 3);

		process.env.PIG_RUNNER_MAX_BRIEFS = "invalid";
		assert.equal(resolveMaxConcurrentBriefs(undefined), 5);
	} finally {
		if (previous === undefined) delete process.env.PIG_RUNNER_MAX_BRIEFS;
		else process.env.PIG_RUNNER_MAX_BRIEFS = previous;
	}

	const sem = new BriefSlotSemaphore(1);
	const ac1 = new AbortController();
	const release1 = await sem.acquire(ac1.signal);
	assert.ok(release1);

	const acAborted = new AbortController();
	const abortedWaiter = sem.acquire(acAborted.signal);
	const ac2 = new AbortController();
	const waiter2 = sem.acquire(ac2.signal);

	acAborted.abort();
	assert.equal(await abortedWaiter, null);

	// Double release must not free more than one slot.
	release1();
	release1();

	const release2 = await waiter2;
	assert.ok(release2);

	const acAlreadyAborted = new AbortController();
	acAlreadyAborted.abort();
	assert.equal(await sem.acquire(acAlreadyAborted.signal), null);

	release2();
});
