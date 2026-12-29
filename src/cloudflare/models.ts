import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { parseModelGateway, registerModelGateway } from "../durable/model-gateway.ts";
import {
	setUnbundledProviderHints,
	type UnbundledProviderHint,
} from "../durable/model-resolution.ts";
import type { CloudflareEnv } from "./env.ts";

interface DirectProviderEnvBinding {
	readonly envKey: (typeof PROVIDER_ENV_KEYS)[number];
	readonly providerId: string;
	readonly subpath: string;
}

const PROVIDER_ENV_KEYS = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"DEEPSEEK_API_KEY",
	"GEMINI_API_KEY",
	"OPENROUTER_API_KEY",
] as const;

const DIRECT_PROVIDER_BINDINGS: readonly DirectProviderEnvBinding[] = [
	{
		envKey: "ANTHROPIC_API_KEY",
		providerId: "anthropic",
		subpath: "@earendil-works/pi-ai/providers/anthropic",
	},
	{
		envKey: "OPENAI_API_KEY",
		providerId: "openai",
		subpath: "@earendil-works/pi-ai/providers/openai",
	},
	{
		envKey: "DEEPSEEK_API_KEY",
		providerId: "deepseek",
		subpath: "@earendil-works/pi-ai/providers/deepseek",
	},
	{
		envKey: "GEMINI_API_KEY",
		providerId: "google",
		subpath: "@earendil-works/pi-ai/providers/google",
	},
	{
		envKey: "OPENROUTER_API_KEY",
		providerId: "openrouter",
		subpath: "@earendil-works/pi-ai/providers/openrouter",
	},
];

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
	for (const key of PROVIDER_ENV_KEYS) {
		const value = env[key];
		if (typeof value === "string" && value !== "") {
			process.env[key] = value;
		}
	}
}

export function openDoModels(
	env: CloudflareEnv,
	options?: OpenDoModelsOptions,
): MutableModels {
	seedProviderEnv(env);
	const models = createModels();
	const directProviders = options?.directProviders ?? CLOUDFLARE_DIRECT_PROVIDERS;
	for (const createDirectProvider of directProviders) {
		models.setProvider(createDirectProvider());
	}
	const gateway = parseModelGateway(env.PIG_MODEL_GATEWAY);
	if (gateway) {
		registerModelGateway(models, gateway);
	}
	const unbundledHints: UnbundledProviderHint[] = [];
	for (const binding of DIRECT_PROVIDER_BINDINGS) {
		const value = env[binding.envKey];
		if (
			typeof value === "string" &&
			value.trim() !== "" &&
			!models.getProvider(binding.providerId)
		) {
			unbundledHints.push({
				envKey: binding.envKey,
				providerId: binding.providerId,
				subpath: binding.subpath,
			});
		}
	}
	setUnbundledProviderHints(models, unbundledHints);
	return models;
}
