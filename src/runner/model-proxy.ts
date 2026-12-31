import type { Api, ApiKeyAuth, Model, Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { RUNNER_MODEL_PROXY_PREFIX, type BriefModelSpec } from "../durable/runner-brief.ts";

export function literalProxyAuth(token: string): ApiKeyAuth {
	return {
		name: "Worker model proxy token",
		resolve: async () => ({ auth: { apiKey: token }, source: "worker model proxy" }),
	};
}

export function modelFromSpec(spec: BriefModelSpec, baseUrl: string): Model<Api> {
	return {
		id: spec.id,
		name: spec.name,
		api: spec.api as Api,
		provider: spec.provider,
		baseUrl,
		reasoning: spec.reasoning,
		input: [...spec.input],
		cost: { ...spec.cost },
		contextWindow: spec.contextWindow,
		maxTokens: spec.maxTokens,
		...(spec.compat ? { compat: spec.compat as never } : {}),
		...(spec.thinkingLevelMap ? { thinkingLevelMap: spec.thinkingLevelMap as never } : {}),
	} as Model<Api>;
}

/**
 * Registers or updates a provider on the runner's local `MutableModels` so all
 * LLM requests flow through the Worker's authenticated `/api/runner/model-proxy`
 * route. The runner never holds upstream provider API keys.
 */
export function ensureProxiedProvider(
	models: MutableModels,
	spec: BriefModelSpec,
	pigUrl: string,
	runnerToken: string,
): void {
	const baseUrl = `${pigUrl.replace(/\/+$/, "")}${RUNNER_MODEL_PROXY_PREFIX}${encodeURIComponent(spec.provider)}`;
	const existing = models.getProvider(spec.provider);
	const proxiedModel = modelFromSpec(spec, baseUrl);
	const remappedExisting = existing
		? existing
				.getModels()
				.filter((item) => item.id !== spec.id)
				.map((item) => ({ ...item, baseUrl }))
		: [];
	const allModels = [proxiedModel, ...remappedExisting];

	if (existing && spec.provider !== "gateway") {
		const wrapped: Provider<Api> = {
			...existing,
			baseUrl,
			auth: { apiKey: literalProxyAuth(runnerToken) },
			getModels: () => allModels,
		};
		models.setProvider(wrapped);
		return;
	}

	models.setProvider(
		createProvider({
			id: spec.provider,
			name: `Worker proxy (${spec.provider})`,
			baseUrl,
			auth: { apiKey: literalProxyAuth(runnerToken) },
			models: allModels,
			api: openAICompletionsApi(),
		}),
	);
}
