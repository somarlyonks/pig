export type CloudflareProviderId =
	| "anthropic"
	| "openai"
	| "deepseek"
	| "google"
	| "openrouter";

export type CloudflareProviderEnvKey =
	| "ANTHROPIC_API_KEY"
	| "OPENAI_API_KEY"
	| "DEEPSEEK_API_KEY"
	| "GEMINI_API_KEY"
	| "OPENROUTER_API_KEY";

export interface CloudflareProviderSpec {
	readonly id: CloudflareProviderId;
	readonly envKey: CloudflareProviderEnvKey;
	readonly subpath: string;
	readonly baseUrl: string;
	readonly authHeaderName: string;
	readonly bearer: boolean;
}

export const CLOUDFLARE_PROVIDERS: readonly CloudflareProviderSpec[] = [
	{
		id: "anthropic",
		envKey: "ANTHROPIC_API_KEY",
		subpath: "@earendil-works/pi-ai/providers/anthropic",
		baseUrl: "https://api.anthropic.com",
		authHeaderName: "x-api-key",
		bearer: false,
	},
	{
		id: "openai",
		envKey: "OPENAI_API_KEY",
		subpath: "@earendil-works/pi-ai/providers/openai",
		baseUrl: "https://api.openai.com/v1",
		authHeaderName: "authorization",
		bearer: true,
	},
	{
		id: "deepseek",
		envKey: "DEEPSEEK_API_KEY",
		subpath: "@earendil-works/pi-ai/providers/deepseek",
		baseUrl: "https://api.deepseek.com",
		authHeaderName: "authorization",
		bearer: true,
	},
	{
		id: "google",
		envKey: "GEMINI_API_KEY",
		subpath: "@earendil-works/pi-ai/providers/google",
		baseUrl: "https://generativelanguage.googleapis.com",
		authHeaderName: "x-goog-api-key",
		bearer: false,
	},
	{
		id: "openrouter",
		envKey: "OPENROUTER_API_KEY",
		subpath: "@earendil-works/pi-ai/providers/openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		authHeaderName: "authorization",
		bearer: true,
	},
];

const PROVIDERS_BY_ID = new Map<string, CloudflareProviderSpec>(
	CLOUDFLARE_PROVIDERS.map((provider) => [provider.id, provider]),
);

export function getCloudflareProvider(id: string): CloudflareProviderSpec | undefined {
	return PROVIDERS_BY_ID.get(id);
}
