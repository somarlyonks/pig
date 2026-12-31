import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { parseModelGateway, registerModelGateway } from "../durable/model-gateway.ts";
import {
	setUnbundledProviderHints,
	type UnbundledProviderHint,
} from "../durable/model-resolution.ts";
import type { CloudflareEnv } from "./env.ts";
import { CLOUDFLARE_PROVIDERS } from "./providers.ts";

export type CloudflareProviderFactory = () => Provider;

export interface OpenDoModelsOptions {
	/**
	 * Direct LLM provider factories (from `@earendil-works/pi-ai/providers/*`)
	 * to register alongside `gateway`. Defaults to `CLOUDFLARE_DIRECT_PROVIDERS`.
	 */
	directProviders?: readonly CloudflareProviderFactory[];
}

/**
 * Direct LLM provider subpaths bundled into this Cloudflare Worker profile.
 * Empty by default because production Workers route through `PIG_MODEL_GATEWAY`
 * (`gateway/*`). Add subpath factories from `@earendil-works/pi-ai/providers/*`
 * here when deploying a Worker that calls a direct provider API.
 *
 * Note: `wrangler.jsonc` aliases `"openai"` to `./src/cloudflare/openai-shim.ts`
 * (which implements only `chat.completions.create()`). Enabling a direct OpenAI
 * provider (or any provider that uses other `openai` SDK APIs such as Responses)
 * requires reviewing or removing that alias.
 */
export const CLOUDFLARE_DIRECT_PROVIDERS: readonly CloudflareProviderFactory[] = [];

export function seedProviderEnv(env: CloudflareEnv): void {
	for (const { envKey } of CLOUDFLARE_PROVIDERS) {
		const value = env[envKey];
		if (typeof value === "string" && value !== "") {
			process.env[envKey] = value;
		}
	}
}

export function openDoModels(
	env: CloudflareEnv,
	options?: OpenDoModelsOptions,
): MutableModels {
	const models = createModels();
	const directProviders = options?.directProviders ?? CLOUDFLARE_DIRECT_PROVIDERS;
	if (directProviders.length > 0) {
		seedProviderEnv(env);
		for (const createDirectProvider of directProviders) {
			models.setProvider(createDirectProvider());
		}
	}
	const gateway = parseModelGateway(env.PIG_MODEL_GATEWAY);
	if (gateway) {
		registerModelGateway(models, gateway);
	}
	const unbundledHints: UnbundledProviderHint[] = [];
	for (const provider of CLOUDFLARE_PROVIDERS) {
		const value = env[provider.envKey];
		if (
			typeof value === "string" &&
			value.trim() !== "" &&
			!models.getProvider(provider.id)
		) {
			unbundledHints.push({
				envKey: provider.envKey,
				providerId: provider.id,
				subpath: provider.subpath,
			});
		}
	}
	setUnbundledProviderHints(models, unbundledHints);
	return models;
}
