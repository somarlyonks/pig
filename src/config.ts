import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ModelGatewayConfig } from "./durable/model-gateway.ts";
import {
	parseAllowedActors,
	parseAppId,
	parsePositiveInt,
	parseServedRepos,
	parseSharedAppConfig,
	parseTablePrefix,
} from "./env-config.ts";
import { normalizePrivateKey } from "./github/private-key.ts";
import { isLogLevel, type LogLevel } from "./logger.ts";

export { parseAllowedActors, parseServedRepos };

export interface AppConfig {
	appId: number;
	privateKey: string;
	webhookSecret: string;
	appSlug: string;
	port: number;
	databasePath: string;
	workspaceRoot: string;
	model: string | undefined;
	thinking: string | undefined;
	/** Optional decision model (e.g. `gateway/subq/subq-snap-1.3`) for natural-language mention routing. */
	decisionModel?: string | undefined;
	/** Optional DeepSeek API key enabling host-side `web_search` and `web_fetch` tools in work and review jobs. */
	deepseekApiKey?: string | undefined;
	/** Optional Exa API key enabling Exa fallback (or standalone Exa) for host-side `web_search` and `web_fetch` tools. */
	exaApiKey?: string | undefined;
	/** OpenAI-compatible endpoint declared by PIG_MODEL_GATEWAY, if any. */
	modelGateway: ModelGatewayConfig | null;
	tablePrefix: string;
	jobTimeoutMs: number;
	logLevel: LogLevel;
	adminToken: string | undefined;
	/** When non-empty, PiG acts only for these GitHub logins. */
	allowedActors: string[];
	/** When non-empty, PiG serves only these repositories; others are ignored. */
	servedRepos: string[];
	/** Maximum concurrent review jobs per repository (defaults to 5). */
	maxConcurrentReviews?: number | undefined;
	/** Reserved for future concurrent work scheduling (defaults to 1 = serial per repository). */
	maxConcurrentWork?: number | undefined;
}

function requireValue(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name]?.trim();
	if (!value) {
		throw new Error(`Missing required environment variable ${name}`);
	}
	return value;
}

function loadPrivateKey(env: NodeJS.ProcessEnv): string {
	const inline = env.PIG_GITHUB_PRIVATE_KEY?.trim();
	if (inline) {
		return normalizePrivateKey(inline.replace(/\\n/g, "\n"));
	}
	const path = env.PIG_GITHUB_PRIVATE_KEY_PATH?.trim();
	if (!path) {
		throw new Error("Set PIG_GITHUB_PRIVATE_KEY or PIG_GITHUB_PRIVATE_KEY_PATH");
	}
	return normalizePrivateKey(readFileSync(resolve(path), "utf8"));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
	const appId = parseAppId(requireValue(env, "PIG_GITHUB_APP_ID"));
	const databasePath = resolve(env.PIG_DATABASE_PATH?.trim() || "./data/pig.sqlite");
	const workspaceRoot = resolve(env.PIG_WORKSPACE_ROOT?.trim() || "./data/workspaces");
	const jobTimeoutMinutes = parsePositiveInt(
		env.PIG_JOB_TIMEOUT_MINUTES,
		30,
		"PIG_JOB_TIMEOUT_MINUTES",
	);
	const tablePrefix = parseTablePrefix(env.PIG_TABLE_PREFIX, "pig_", "PIG_TABLE_PREFIX", true);

	const logLevelRaw = env.PIG_LOG_LEVEL?.trim() || "info";
	if (!isLogLevel(logLevelRaw)) {
		throw new Error("PIG_LOG_LEVEL must be one of debug, info, warn, error");
	}

	const port = parsePositiveInt(env.PIG_PORT, 8787, "PIG_PORT");
	if (port > 65535) {
		throw new Error("PIG_PORT must be a valid TCP port");
	}

	return {
		appId,
		privateKey: loadPrivateKey(env),
		webhookSecret: requireValue(env, "PIG_WEBHOOK_SECRET"),
		appSlug: env.PIG_APP_SLUG?.trim() || "pig",
		port,
		databasePath,
		workspaceRoot,
		...parseSharedAppConfig(env),
		tablePrefix,
		jobTimeoutMs: jobTimeoutMinutes * 60 * 1000,
		logLevel: logLevelRaw,
		allowedActors: parseAllowedActors(env.PIG_ALLOWED_ACTORS),
		servedRepos: parseServedRepos(env.PIG_REPOS),
	};
}
