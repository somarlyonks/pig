import { test } from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { createModels } from "@earendil-works/pi-ai/models";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	ModelGatewayConfigError,
	gatewayModel,
	materializeModelGateway,
	parseModelGateway,
	registerModelGateway,
} from "../src/durable/model-gateway.ts";
import {
	createModelRuntime,
	lookupBuiltinCatalogModel,
	resolveModel,
} from "../src/durable/models.ts";

function userMessage(text: string) {
	return { role: "user" as const, content: text, timestamp: 0 };
}

function catalogEntry(provider: string, index = 0): Model<Api> {
	const models = getBuiltinModels as unknown as (id: string) => Model<Api>[];
	const entry = models(provider)[index];
	assert.ok(entry, `expected a builtin ${provider} model`);
	return entry;
}

const GATEWAY = JSON.stringify({
	baseUrl: "http://127.0.0.1:6712/v1/",
	apiKey: "sk-gateway",
	models: ["deepseek/deepseek-flash"],
});

test("parses a gateway declaration and normalizes the base URL", () => {
	const gateway = parseModelGateway(GATEWAY);
	assert.ok(gateway);
	assert.equal(gateway.baseUrl, "http://127.0.0.1:6712/v1");
	assert.equal(gateway.apiKey, "sk-gateway");
	assert.deepEqual(gateway.models, [
		{
			id: "deepseek/deepseek-flash",
			alias: null,
			name: null,
			reasoning: null,
			input: null,
			contextWindow: null,
			maxTokens: null,
			cost: null,
			compat: null,
			thinkingLevelMap: null,
		},
	]);
});

test("treats an absent or blank declaration as unconfigured", () => {
	assert.equal(parseModelGateway(undefined), null);
	assert.equal(parseModelGateway("   "), null);
});

test("reads per-model overrides", () => {
	const gateway = parseModelGateway(
		JSON.stringify({
			baseUrl: "https://gateway.example/v1",
			apiKey: "k",
			models: [
				{
					id: "ark/deepseek-v4.1-flash",
					alias: "deepseek/deepseek-flash",
					name: "Ark Flash",
					reasoning: true,
					input: ["text", "image"],
					contextWindow: 200_000,
					maxTokens: 8_192,
					cost: { input: 0.1, output: 0.2 },
				},
			],
		}),
	);
	assert.deepEqual(gateway?.models[0], {
		id: "ark/deepseek-v4.1-flash",
		alias: "deepseek/deepseek-flash",
		name: "Ark Flash",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 200_000,
		maxTokens: 8_192,
		cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
		compat: null,
		thinkingLevelMap: null,
	});
});

test("rejects malformed declarations", () => {
	const cases: [string, RegExp][] = [
		["not json", /is not valid JSON/],
		[JSON.stringify([]), /must be a JSON object/],
		[JSON.stringify({ apiKey: "k", models: ["m"] }), /baseUrl/],
		[JSON.stringify({ baseUrl: "ftp://x", apiKey: "k", models: ["m"] }), /http/],
		[JSON.stringify({ baseUrl: "https://x", models: ["m"] }), /apiKey/],
		[JSON.stringify({ baseUrl: "https://x", apiKey: "k" }), /models array/],
		[JSON.stringify({ baseUrl: "https://x", apiKey: "k", models: [] }), /models array/],
		[
			JSON.stringify({ baseUrl: "https://x", apiKey: "k", models: ["m"], model: "x" }),
			/does not accept the field model/,
		],
		[
			JSON.stringify({
				baseUrl: "https://x",
				apiKey: "k",
				models: [{ id: "m", contextwindow: 1000 }],
			}),
			/does not accept the field contextwindow/,
		],
		[
			JSON.stringify({
				baseUrl: "https://x",
				apiKey: "k",
				models: [{ id: "m", input: ["audio"] }],
			}),
			/"text" and "image"/,
		],
		[
			JSON.stringify({
				baseUrl: "https://x",
				apiKey: "k",
				models: [{ id: "m", contextWindow: 0 }],
			}),
			/positive integer/,
		],
		[
			JSON.stringify({
				baseUrl: "https://x",
				apiKey: "k",
				models: [{ id: "m", cost: { input: -1 } }],
			}),
			/non-negative number/,
		],
	];
	for (const [raw, expected] of cases) {
		assert.throws(() => parseModelGateway(raw), (error: unknown) => {
			assert.ok(error instanceof ModelGatewayConfigError, `expected a config error for ${raw}`);
			assert.match(error.message, expected);
			return true;
		});
	}
});

test("inherits a matching catalog entry, including wire details", () => {
	const entry = catalogEntry("deepseek");
	const model = gatewayModel(
		{
			id: entry.id,
			alias: `deepseek/${entry.id}`,
			name: null,
			reasoning: null,
			input: null,
			contextWindow: null,
			maxTokens: null,
			cost: null,
		},
		"https://gateway.example/v1",
		lookupBuiltinCatalogModel,
	);
	assert.equal(model.api, "openai-completions");
	assert.equal(model.provider, "gateway");
	assert.equal(model.baseUrl, "https://gateway.example/v1");
	assert.equal(model.name, entry.name);
	assert.equal(model.reasoning, entry.reasoning);
	assert.equal(model.contextWindow, entry.contextWindow);
	assert.equal(model.maxTokens, entry.maxTokens);
	assert.deepEqual(model.input, entry.input);
	assert.deepEqual(model.cost, entry.cost);
	assert.deepEqual(model.thinkingLevelMap, entry.thinkingLevelMap);
	assert.deepEqual(model.compat, entry.compat);
});

test("does not inherit a wire format the gateway cannot serve", () => {
	const entry = catalogEntry("anthropic");
	const model = gatewayModel(
		{
			id: `ark/${entry.id}`,
			alias: `anthropic/${entry.id}`,
			name: null,
			reasoning: null,
			input: null,
			contextWindow: null,
			maxTokens: null,
			cost: null,
		},
		"https://gateway.example/v1",
		lookupBuiltinCatalogModel,
	);
	assert.equal(model.api, "openai-completions");
	assert.equal(model.contextWindow, entry.contextWindow);
	assert.equal(model.compat, undefined);
	assert.equal(model.thinkingLevelMap, undefined);
});

test("resolves explicit gateway fields and defaults without a builtin catalog lookup", async () => {
	const entry = catalogEntry("deepseek");
	const defaultModel = gatewayModel(
		{
			id: entry.id,
			alias: `deepseek/${entry.id}`,
			name: null,
			reasoning: null,
			input: null,
			contextWindow: null,
			maxTokens: null,
			cost: null,
		},
		"https://gateway.example/v1",
	);
	assert.equal(defaultModel.name, entry.id);
	assert.equal(defaultModel.reasoning, false);
	assert.deepEqual(defaultModel.input, ["text"]);
	assert.equal(defaultModel.contextWindow, 128_000);
	assert.equal(defaultModel.maxTokens, 16_384);
	assert.deepEqual(defaultModel.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.equal(defaultModel.compat, undefined);
	assert.equal(defaultModel.thinkingLevelMap, undefined);

	const explicitGateway = parseModelGateway(
		JSON.stringify({
			baseUrl: "https://gateway.example/v1",
			apiKey: "sk-gateway",
			models: [
				{
					id: "ark/custom",
					alias: `deepseek/${entry.id}`,
					name: "Custom Ark",
					reasoning: true,
					input: ["text", "image"],
					contextWindow: 64_000,
					maxTokens: 4_096,
					cost: { input: 0.5, output: 1.5 },
				},
			],
		}),
	);
	assert.ok(explicitGateway);
	const leanModels = createModels();
	registerModelGateway(leanModels, explicitGateway);
	assert.deepEqual(
		leanModels.getProviders().map((provider) => provider.id),
		["gateway"],
	);
	const resolved = await resolveModel(leanModels, "gateway/ark/custom", "high");
	assert.equal(resolved.model.name, "Custom Ark");
	assert.equal(resolved.model.reasoning, true);
	assert.deepEqual(resolved.model.input, ["text", "image"]);
	assert.equal(resolved.model.contextWindow, 64_000);
	assert.equal(resolved.model.maxTokens, 4_096);
	assert.deepEqual(resolved.model.cost, { input: 0.5, output: 1.5, cacheRead: 0, cacheWrite: 0 });

	// Node callers using createModelRuntime still inherit alias metadata via the injected catalog lookup.
	const aliasOnlyGateway = parseModelGateway(
		JSON.stringify({
			baseUrl: "https://gateway.example/v1",
			apiKey: "sk-gateway",
			models: [{ id: "ark/aliased", alias: `deepseek/${entry.id}` }],
		}),
	);
	assert.ok(aliasOnlyGateway);
	const nodeModels = createModelRuntime(aliasOnlyGateway);
	const inherited = await resolveModel(nodeModels, "gateway/ark/aliased", null);
	assert.equal(inherited.model.name, entry.name);
	assert.equal(inherited.model.contextWindow, entry.contextWindow);
	assert.deepEqual(inherited.model.compat, entry.compat);
});

test("falls back to defaults for a model the catalog does not know", () => {
	const model = gatewayModel(
		{
			id: "local/some-model",
			alias: null,
			name: null,
			reasoning: null,
			input: null,
			contextWindow: null,
			maxTokens: null,
			cost: null,
		},
		"https://gateway.example/v1",
	);
	assert.equal(model.name, "local/some-model");
	assert.equal(model.reasoning, false);
	assert.deepEqual(model.input, ["text"]);
	assert.equal(model.contextWindow, 128_000);
	assert.equal(model.maxTokens, 16_384);
	assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("explicit fields win over the alias", () => {
	const entry = catalogEntry("deepseek");
	const model = gatewayModel(
		{
			id: entry.id,
			alias: `deepseek/${entry.id}`,
			name: "Renamed",
			reasoning: false,
			input: ["text"],
			contextWindow: 4_096,
			maxTokens: 1_024,
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		},
		"https://gateway.example/v1",
		lookupBuiltinCatalogModel,
	);
	assert.equal(model.name, "Renamed");
	assert.equal(model.reasoning, false);
	assert.deepEqual(model.input, ["text"]);
	assert.equal(model.contextWindow, 4_096);
	assert.equal(model.maxTokens, 1_024);
	assert.deepEqual(model.cost, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
});

test("resolves a configured gateway model without provider keys", async () => {
	const gateway = parseModelGateway(GATEWAY);
	assert.ok(gateway);
	const models = createModelRuntime(gateway);

	const qualified = await resolveModel(models, "gateway/deepseek/deepseek-flash", null);
	assert.deepEqual(qualified.ref, {
		provider: "gateway",
		modelId: "deepseek/deepseek-flash",
	});

	const fallback = await resolveModel(models, null, null);
	assert.equal(fallback.ref.provider, "gateway");
	assert.equal(fallback.model.baseUrl, "http://127.0.0.1:6712/v1");

	const thinking = await resolveModel(models, "gateway/deepseek/deepseek-flash", "low");
	assert.equal(thinking.thinking, "low");
});

test("parses explicit compat and thinkingLevelMap and materializes alias metadata for catalog-free Workers", async () => {
	const deepseek = catalogEntry("deepseek");
	const parsed = parseModelGateway(
		JSON.stringify({
			baseUrl: "https://gateway.example/v1",
			apiKey: "sk-gw",
			models: [
				{
					id: "vercel/deepseek/deepseek-v4.1-flash",
					alias: `deepseek/${deepseek.id}`,
				},
				{
					id: "fireworks/custom-ds",
					name: "Fireworks DS",
					reasoning: true,
					compat: {
						supportsStore: false,
						maxTokensField: "max_tokens",
						thinkingFormat: "openai",
					},
					thinkingLevelMap: {
						off: "none",
						high: "high",
					},
				},
			],
		}),
	);
	assert.ok(parsed);
	assert.deepEqual(parsed.models[1]?.compat, {
		supportsStore: false,
		maxTokensField: "max_tokens",
		thinkingFormat: "openai",
	});
	assert.deepEqual(parsed.models[1]?.thinkingLevelMap, {
		off: "none",
		high: "high",
	});

	// Hydrating against the builtin catalog preserves all alias metadata for a
	// catalog-free runtime (Cloudflare Worker).
	const materialized = materializeModelGateway(parsed, lookupBuiltinCatalogModel);
	const reparsed = parseModelGateway(JSON.stringify(materialized));
	assert.ok(reparsed);

	const workerModels = createModels();
	registerModelGateway(workerModels, reparsed);

	const aliased = await resolveModel(
		workerModels,
		"gateway/vercel/deepseek/deepseek-v4.1-flash",
		"high",
	);
	assert.equal(aliased.model.reasoning, deepseek.reasoning);
	assert.equal(aliased.model.contextWindow, deepseek.contextWindow);
	assert.equal(aliased.model.maxTokens, deepseek.maxTokens);
	assert.deepEqual(aliased.model.input, deepseek.input);
	assert.deepEqual(aliased.model.compat, deepseek.compat);
	assert.deepEqual(aliased.model.thinkingLevelMap, deepseek.thinkingLevelMap);

	const custom = await resolveModel(workerModels, "gateway/fireworks/custom-ds", "high");
	assert.equal(custom.model.name, "Fireworks DS");
	assert.equal(custom.model.reasoning, true);
	assert.deepEqual(custom.model.compat, {
		supportsStore: false,
		maxTokensField: "max_tokens",
		thinkingFormat: "openai",
	});
	assert.deepEqual(custom.model.thinkingLevelMap, {
		off: "none",
		high: "high",
	});

	// Unknown explicit alias fails loudly during materialization.
	const badAlias = parseModelGateway(
		JSON.stringify({
			baseUrl: "https://gateway.example/v1",
			apiKey: "sk-gw",
			models: [{ id: "bad/model", alias: "deepseek/does-not-exist" }],
		}),
	);
	assert.ok(badAlias);
	assert.throws(
		() => materializeModelGateway(badAlias, lookupBuiltinCatalogModel),
		ModelGatewayConfigError,
	);
});

test("leaves the runtime untouched without a gateway", async () => {
	const models = createModelRuntime(null);
	assert.equal(models.getProvider("gateway"), undefined);
	await assert.rejects(
		() => resolveModel(models, "gateway/anything", null),
		/Could not find model/,
	);
});

type SeenRequest = {
	url: string | undefined;
	authorization: string | undefined;
	body: unknown;
};

test("streams through the declared endpoint using the aliased wire format", async () => {
	const seen: SeenRequest[] = [];
	const server = createServer((request, response) => {
		let raw = "";
		request.on("data", (chunk) => {
			raw += String(chunk);
		});
		request.on("end", () => {
			seen.push({
				url: request.url,
				authorization: request.headers.authorization,
				body: JSON.parse(raw),
			});
			response.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: object, finish: string | null): string =>
				`data: ${JSON.stringify({
					id: "chat-1",
					object: "chat.completion.chunk",
					created: 0,
					model: "ark/flash",
					choices: [{ index: 0, delta, finish_reason: finish }],
				})}\n\n`;
			response.write(chunk({ role: "assistant", content: "hello" }, null));
			response.write(chunk({}, "stop"));
			response.write("data: [DONE]\n\n");
			response.end();
		});
	});
	await new Promise<void>((ready) => {
		server.listen(0, "127.0.0.1", ready);
	});
	try {
		const address = server.address();
		assert.ok(address && typeof address === "object");
		const gateway = parseModelGateway(
			JSON.stringify({
				baseUrl: `http://127.0.0.1:${address.port}/v1`,
				apiKey: "sk-gateway",
				models: [{ id: "ark/flash", alias: "deepseek/deepseek-flash" }],
			}),
		);
		assert.ok(gateway);
		const models = createModelRuntime(gateway);
		const resolved = await resolveModel(models, "gateway/ark/flash", "high");
		const result = await models
			.streamSimple(
				resolved.model,
				{ messages: [userMessage("hi")] },
				{ reasoning: "high" },
			)
			.result();
		assert.deepEqual(result.content, [{ type: "text", text: "hello" }]);
		assert.equal(seen.length, 1);
		assert.equal(seen[0]?.url, "/v1/chat/completions");
		assert.equal(seen[0]?.authorization, "Bearer sk-gateway");
		// The wire id stays the gateway id; the request shape comes from the alias.
		assert.deepEqual(seen[0]?.body, {
			model: "ark/flash",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
			stream_options: { include_usage: true },
			max_tokens: catalogEntry("deepseek").maxTokens,
			thinking: { type: "enabled" },
			reasoning_effort: "high",
		});
	} finally {
		await new Promise<void>((closed) => {
			server.close(() => closed());
		});
	}
});
