import type { JsonValue } from "@earendil-works/chord/json";
import type { Api, CacheRetention, Model, Models } from "@earendil-works/pi-ai";
import { AssistantEntry } from "@earendil-works/pi-durable";

export type CacheRetentionPolicy = "short" | "long-when-supported";

export interface PromptCacheMetrics {
	[key: string]: JsonValue;
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
	missedRequests: number;
	missedCostUsd: number;
}

interface EntryLike {
	kind: string;
	model?: readonly unknown[];
}

interface UsageLike {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	cost?: { total?: unknown } | undefined;
}

/**
 * Whether pi-ai's model metadata advertises a long prompt cache entry (such as
 * Anthropic's 1-hour cache) and does not disable it in provider compatibility.
 * Avoids sending `prompt_cache_retention` to endpoints that reject it.
 */
export function hasLongCacheRetention(model: Model<Api>): boolean {
	const compat = model.compat as { supportsLongCacheRetention?: boolean } | undefined;
	const promptCache = (model as { promptCache?: { long?: unknown } }).promptCache;
	return promptCache?.long !== undefined && compat?.supportsLongCacheRetention !== false;
}

export function selectCacheRetention(
	model: Model<Api>,
	policy: CacheRetentionPolicy,
): CacheRetention | undefined {
	if (policy === "short") return "short";
	return hasLongCacheRetention(model) ? "long" : undefined;
}

/**
 * Wraps a `Models` runtime so every request without an explicit `cacheRetention`
 * receives the conversation's policy:
 * - `"short"` for bursty GitHub jobs and one-off classifications, preventing an
 *   ambient `PI_CACHE_RETENTION=long` from paying long-cache write premiums.
 * - `"long-when-supported"` for continuing WeChat conversations whose turns
 *   often arrive minutes to an hour apart.
 */
export function wrapModelsWithCacheRetention(
	models: Models,
	policy: CacheRetentionPolicy,
): Models {
	const streamSimple: Models["streamSimple"] = (model, context, options) => {
		if (options?.cacheRetention !== undefined) {
			return models.streamSimple(model, context, options);
		}
		const retention = selectCacheRetention(model, policy);
		return models.streamSimple(
			model,
			context,
			retention ? { ...options, cacheRetention: retention } : options,
		);
	};
	const completeSimple: Models["completeSimple"] = (model, context, options) => {
		if (options?.cacheRetention !== undefined) {
			return models.completeSimple(model, context, options);
		}
		const retention = selectCacheRetention(model, policy);
		return models.completeSimple(
			model,
			context,
			retention ? { ...options, cacheRetention: retention } : options,
		);
	};
	return new Proxy(models, {
		get(target, property) {
			if (property === Symbol.for("pig.modelsTarget")) return target;
			if (property === "streamSimple") return streamSimple;
			if (property === "completeSimple") return completeSimple;
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function finiteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function roundUsd(value: number): number {
	return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Summarizes prompt-cache efficiency from a conversation's assistant entries.
 * A request with input tokens is counted as a cache miss when less than half of
 * its total input came from the provider's prompt cache.
 */
export function summarizePromptCache(entries: readonly EntryLike[]): PromptCacheMetrics {
	let requests = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let costUsd = 0;
	let missedRequests = 0;
	let missedCostUsd = 0;

	for (const entry of entries) {
		if (entry.kind !== AssistantEntry.kind) continue;
		for (const raw of entry.model ?? []) {
			const message = raw as { role?: unknown; stopReason?: unknown; usage?: UsageLike };
			if (message.role !== "assistant" || !message.usage) continue;
			if (message.stopReason === "error" || message.stopReason === "aborted") continue;
			const uncachedInput = finiteNumber(message.usage.input);
			const read = finiteNumber(message.usage.cacheRead);
			const write = finiteNumber(message.usage.cacheWrite);
			const output = finiteNumber(message.usage.output);
			const totalInput = uncachedInput + read + write;
			const totalCost = finiteNumber(message.usage.cost?.total);
			requests += 1;
			inputTokens += totalInput;
			outputTokens += output;
			cacheReadTokens += read;
			cacheWriteTokens += write;
			costUsd += totalCost;
			if (totalInput > 0 && read < totalInput / 2) {
				missedRequests += 1;
				missedCostUsd += totalCost;
			}
		}
	}

	return {
		requests,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		costUsd: roundUsd(costUsd),
		missedRequests,
		missedCostUsd: roundUsd(missedCostUsd),
	};
}
