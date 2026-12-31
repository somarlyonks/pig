import type { AppConfig } from "../config.ts";
import { parseAppId, parseSharedAppConfig, parseTablePrefix } from "../env-config.ts";
import { normalizePrivateKey } from "../github/private-key.ts";
import type { CloudflareEnv } from "./env.ts";
import { webhookPlanConfig } from "./webhook.ts";

function required(env: CloudflareEnv, name: keyof CloudflareEnv): string {
	const value = env[name];
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`Missing Cloudflare secret ${String(name)}`);
	}
	return value.trim();
}

export function cloudflareConfig(env: CloudflareEnv): AppConfig {
	const { appSlug, allowedActors, servedRepos } = webhookPlanConfig(env);
	return {
		appId: parseAppId(required(env, "PIG_GITHUB_APP_ID")),
		privateKey: normalizePrivateKey(
			required(env, "PIG_GITHUB_PRIVATE_KEY").replace(/\\n/g, "\n"),
		),
		webhookSecret: required(env, "PIG_WEBHOOK_SECRET"),
		appSlug,
		port: 0,
		databasePath: ":do:",
		workspaceRoot: "/tmp/pig",
		...parseSharedAppConfig(env),
		tablePrefix: parseTablePrefix(env.PIG_TABLE_PREFIX, "pig_", "PIG_TABLE_PREFIX"),
		jobTimeoutMs: 30 * 60_000,
		logLevel: "info",
		allowedActors,
		servedRepos,
	};
}
