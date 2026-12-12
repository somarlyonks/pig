import type { DurableObjectNamespace, R2Bucket } from "@cloudflare/workers-types";

export interface CloudflareEnv {
	REPOS: DurableObjectNamespace;
	ILINK?: DurableObjectNamespace;
	ILINK_MEDIA?: R2Bucket;
	PIG_GITHUB_APP_ID: string;
	PIG_GITHUB_PRIVATE_KEY: string;
	PIG_WEBHOOK_SECRET: string;
	PIG_ADMIN_TOKEN?: string;
	PIG_ALLOWED_ACTORS?: string;
	PIG_REPOS?: string;
	PIG_APP_SLUG?: string;
	PIG_TABLE_PREFIX?: string;
	PIG_MODEL?: string;
	PIG_THINKING?: string;
	PIG_DECISION_MODEL?: string;
	PIG_MODEL_GATEWAY?: string;
	PIG_RUNNER_URL?: string;
	PIG_RUNNER_TOKEN?: string;
	PIG_RUNNER_TRANSPORT?: string;
	PIG_ILINK_SECRET?: string;
	PIG_ILINK_RELAY_URL?: string;
	PIG_ILINK_MEDIA_PUBLIC_URL?: string;
	PIG_ILINK_TABLE_PREFIX?: string;
	PIG_ILINK_MODEL?: string;
	PIG_ILINK_THINKING?: string;
	PIG_ILINK_INSTRUCTIONS?: string;
	PIG_ILINK_ALLOW_USERS?: string;
	PIG_ILINK_GITHUB_ACTOR?: string;
	PIG_ILINK_MAX_TURNS?: string;
	PIG_ILINK_TURN_TIMEOUT_SECONDS?: string;
	PIG_ILINK_MAX_DELIVERY_ATTEMPTS?: string;
	ANTHROPIC_API_KEY?: string;
	OPENAI_API_KEY?: string;
	DEEPSEEK_API_KEY?: string;
	GEMINI_API_KEY?: string;
	OPENROUTER_API_KEY?: string;
}
