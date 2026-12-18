import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseModelGateway, type ModelGatewayConfig } from "./durable/model-gateway.ts";
import { normalizePrivateKey } from "./github/private-key.ts";
import { isLogLevel, type LogLevel } from "./logger.ts";
import { parseRepoList } from "./repositories.ts";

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
}

function requireValue(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name]?.trim();
	if (!value) {
		throw new Error(`Missing required environment variable ${name}`);
	}
	return value;
}

function readPositiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
	const raw = env[name];
	if (raw === undefined || raw.trim() === "") {
		return fallback;
	}
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new Error(`${name} must be a positive integer`);
	}
	return parsed;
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
	const appId = Number(requireValue(env, "PIG_GITHUB_APP_ID"));
	if (!Number.isInteger(appId) || appId <= 0) {
		throw new Error("PIG_GITHUB_APP_ID must be a positive integer");
	}

	const databasePath = resolve(env.PIG_DATABASE_PATH?.trim() || "./data/pig.sqlite");
	const workspaceRoot = resolve(
		env.PIG_WORKSPACE_ROOT?.trim() || "./data/workspaces",
	);

	const jobTimeoutMinutes = readPositiveInteger(env, "PIG_JOB_TIMEOUT_MINUTES", 30);
	const tablePrefix = env.PIG_TABLE_PREFIX === undefined ? "pig_" : env.PIG_TABLE_PREFIX.trim();
	if (tablePrefix !== "" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tablePrefix)) {
		throw new Error("PIG_TABLE_PREFIX must be a SQLite identifier prefix");
	}
	if (tablePrefix.startsWith("sqlite_")) {
		throw new Error("PIG_TABLE_PREFIX cannot start with sqlite_");
	}

	const logLevelRaw = env.PIG_LOG_LEVEL?.trim() || "info";
	if (!isLogLevel(logLevelRaw)) {
		throw new Error("PIG_LOG_LEVEL must be one of debug, info, warn, error");
	}

	const port = readPositiveInteger(env, "PIG_PORT", 8787);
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
		model: env.PIG_MODEL?.trim() || undefined,
		thinking: env.PIG_THINKING?.trim() || undefined,
		decisionModel: env.PIG_DECISION_MODEL?.trim() || undefined,
		deepseekApiKey: env.DEEPSEEK_API_KEY?.trim() || undefined,
		exaApiKey: env.EXA_API_KEY?.trim() || undefined,
		modelGateway: parseModelGateway(env.PIG_MODEL_GATEWAY),
		tablePrefix,
		jobTimeoutMs: jobTimeoutMinutes * 60 * 1000,
		logLevel: logLevelRaw,
		adminToken: env.PIG_ADMIN_TOKEN?.trim() || undefined,
		allowedActors: parseAllowedActors(env.PIG_ALLOWED_ACTORS),
		servedRepos: parseServedRepos(env.PIG_REPOS),
	};
}

export function parseAllowedActors(raw: string | undefined): string[] {
	return (raw ?? "")
		.split(",")
		.map((login) => login.trim().toLowerCase())
		.filter((login) => login !== "");
}

/**
 * The repositories this instance serves. An empty list means "every repository
 * this installation covers", so an unparseable entry fails at startup: silently
 * dropping it would turn one typo into an instance that serves everything.
 */
export function parseServedRepos(raw: string | undefined): string[] {
	return parseRepoList(raw, "PIG_REPOS");
}
