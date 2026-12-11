import { test } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { AssistantEntry } from "@earendil-works/pi-durable";
import {
	hasLongCacheRetention,
	selectCacheRetention,
	summarizePromptCache,
	wrapModelsWithCacheRetention,
} from "../src/durable/prompt-cache.ts";

function fakeModel(overrides: Record<string, unknown> = {}): Model<Api> {
	return {
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 8_192,
		...overrides,
	} as unknown as Model<Api>;
}

test("selectCacheRetention picks short vs long based on policy and model support", () => {
	const withLong = fakeModel({ promptCache: { short: 300_000, long: 3_600_000 } });
	const compatOff = fakeModel({
		promptCache: { short: 300_000, long: 3_600_000 },
		compat: { supportsLongCacheRetention: false },
	});
	const withoutLong = fakeModel({});

	assert.equal(hasLongCacheRetention(withLong), true);
	assert.equal(hasLongCacheRetention(compatOff), false);
	assert.equal(hasLongCacheRetention(withoutLong), false);

	assert.equal(selectCacheRetention(withLong, "short"), "short");
	assert.equal(selectCacheRetention(withLong, "long-when-supported"), "long");
	assert.equal(selectCacheRetention(compatOff, "long-when-supported"), undefined);
	assert.equal(selectCacheRetention(withoutLong, "long-when-supported"), undefined);
});

test("wrapModelsWithCacheRetention injects default retention and preserves explicit overrides", () => {
	const seen: Array<SimpleStreamOptions | undefined> = [];
	const base = {
		streamSimple: (_model: Model<Api>, _context: unknown, options?: SimpleStreamOptions) => {
			seen.push(options);
			return null as never;
		},
		completeSimple: (_model: Model<Api>, _context: unknown, options?: SimpleStreamOptions) => {
			seen.push(options);
			return Promise.resolve(null as never);
		},
	} as unknown as Models;

	const longModel = fakeModel({ promptCache: { long: 3_600_000 } });
	const plainModel = fakeModel({});

	const shortWrapped = wrapModelsWithCacheRetention(base, "short");
	shortWrapped.streamSimple(longModel, { messages: [] });
	assert.equal(seen.at(-1)?.cacheRetention, "short");

	shortWrapped.streamSimple(longModel, { messages: [] }, { cacheRetention: "none" });
	assert.equal(seen.at(-1)?.cacheRetention, "none");

	const longWrapped = wrapModelsWithCacheRetention(base, "long-when-supported");
	longWrapped.streamSimple(longModel, { messages: [] });
	assert.equal(seen.at(-1)?.cacheRetention, "long");

	longWrapped.streamSimple(plainModel, { messages: [] });
	assert.equal(seen.at(-1)?.cacheRetention, undefined);
});

test("summarizePromptCache aggregates tokens, cache hits, misses, and cost", () => {
	const entries = [
		{
			kind: AssistantEntry.kind,
			model: [
				{
					role: "assistant",
					stopReason: "toolUse",
					usage: {
						input: 500,
						output: 200,
						cacheRead: 0,
						cacheWrite: 9_500,
						cost: { total: 0.04 },
					},
				},
			],
		},
		{
			kind: AssistantEntry.kind,
			model: [
				{
					role: "assistant",
					stopReason: "stop",
					usage: {
						input: 300,
						output: 150,
						cacheRead: 9_700,
						cacheWrite: 0,
						cost: { total: 0.006 },
					},
				},
			],
		},
		{
			kind: AssistantEntry.kind,
			model: [
				{
					role: "assistant",
					stopReason: "error",
					usage: { input: 999, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 1 } },
				},
			],
		},
	];

	const summary = summarizePromptCache(entries);
	assert.equal(summary.requests, 2);
	assert.equal(summary.inputTokens, 20_000);
	assert.equal(summary.outputTokens, 350);
	assert.equal(summary.cacheReadTokens, 9_700);
	assert.equal(summary.cacheWriteTokens, 9_500);
	assert.equal(summary.costUsd, 0.046);
	assert.equal(summary.missedRequests, 1);
	assert.equal(summary.missedCostUsd, 0.04);
});
