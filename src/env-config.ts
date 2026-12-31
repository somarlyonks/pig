import { parseModelGateway, type ModelGatewayConfig } from "./durable/model-gateway.ts";
import { DEFAULT_MAX_CONCURRENT_REVIEWS } from "./durable/schedule.ts";
import { parseRepoList } from "./repositories.ts";

/** Workers- and Node-safe environment parsing helpers shared by both hosts. */

export function parsePositiveInt(
	raw: string | undefined,
	fallback: number,
	name: string,
): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new Error(`${name} must be a positive integer`);
	}
	return parsed;
}

export function parseBoundedInt(
	raw: string | undefined,
	fallback: number,
	min: number,
	max: number,
	name: string,
): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
		throw new Error(`${name} must be an integer between ${min} and ${max}`);
	}
	return parsed;
}

export function parseAppId(raw: string): number {
	const appId = Number(raw);
	if (!Number.isInteger(appId) || appId <= 0) {
		throw new Error("PIG_GITHUB_APP_ID must be a positive integer");
	}
	return appId;
}

export function parseTablePrefix(
	raw: string | undefined,
	fallback: string,
	name: string,
	rejectSqlite = false,
): string {
	const prefix = raw === undefined ? fallback : raw.trim();
	if (prefix !== "" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
		throw new Error(`${name} must be a SQLite identifier prefix`);
	}
	if (rejectSqlite && prefix.startsWith("sqlite_")) {
		throw new Error(`${name} cannot start with sqlite_`);
	}
	return prefix;
}

export function parseOptionalHttpUrl(raw: string | undefined, name: string): string | null {
	const value = raw?.trim() || null;
	if (value !== null && !/^https?:\/\/[^\s]+$/.test(value)) {
		throw new Error(`${name} must be an http(s) URL`);
	}
	return value;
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

export interface SharedAppEnv {
	PIG_MODEL?: string | undefined;
	PIG_THINKING?: string | undefined;
	PIG_DECISION_MODEL?: string | undefined;
	DEEPSEEK_API_KEY?: string | undefined;
	EXA_API_KEY?: string | undefined;
	PIG_MODEL_GATEWAY?: string | undefined;
	PIG_ADMIN_TOKEN?: string | undefined;
	PIG_MAX_CONCURRENT_REVIEWS?: string | undefined;
}

export function parseSharedAppConfig(env: SharedAppEnv): {
	model: string | undefined;
	thinking: string | undefined;
	decisionModel: string | undefined;
	deepseekApiKey: string | undefined;
	exaApiKey: string | undefined;
	modelGateway: ModelGatewayConfig | null;
	adminToken: string | undefined;
	maxConcurrentReviews: number;
} {
	return {
		model: env.PIG_MODEL?.trim() || undefined,
		thinking: env.PIG_THINKING?.trim() || undefined,
		decisionModel: env.PIG_DECISION_MODEL?.trim() || undefined,
		deepseekApiKey: env.DEEPSEEK_API_KEY?.trim() || undefined,
		exaApiKey: env.EXA_API_KEY?.trim() || undefined,
		modelGateway: parseModelGateway(env.PIG_MODEL_GATEWAY),
		adminToken: env.PIG_ADMIN_TOKEN?.trim() || undefined,
		maxConcurrentReviews: parsePositiveInt(
			env.PIG_MAX_CONCURRENT_REVIEWS,
			DEFAULT_MAX_CONCURRENT_REVIEWS,
			"PIG_MAX_CONCURRENT_REVIEWS",
		),
	};
}
