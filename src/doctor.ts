import type { GitHubClient } from "./github/app.ts";
import type { Models } from "@earendil-works/pi-ai/models";
import { splitRepository } from "./github/repo.ts";
import { resolveModel } from "./durable/models.ts";
import type { AppConfig } from "./config.ts";

export type CheckLevel = "ok" | "warn" | "fail";

export interface Check {
	level: CheckLevel;
	title: string;
	detail: string;
}

const REQUIRED_PERMISSIONS: { name: string; level: string; why: string }[] = [
	{ name: "metadata", level: "read", why: "mandatory" },
	{ name: "contents", level: "write", why: "branches and commits" },
	{ name: "issues", level: "write", why: "progress comments and anchor issues" },
	{ name: "pull_requests", level: "write", why: "pull requests and reviews" },
];

/** Webhook events PiG must receive, with the label GitHub shows. */
const REQUIRED_EVENTS: { event: string; label: string }[] = [
	{ event: "issue_comment", label: "Issue comment" },
	{ event: "pull_request", label: "Pull request" },
	{ event: "pull_request_review_comment", label: "Pull request review comment" },
];

const WRITE = new Set(["write", "admin"]);

/** Permissions PiG never uses; holding them only widens the blast radius. */
const EXCESS_PERMISSIONS = [
	"administration",
	"secrets",
	"actions",
	"workflows",
	"packages",
	"pages",
	"deployments",
	"codespaces",
	"environments",
	"security_events",
	"organization_administration",
];

function permissionSatisfied(granted: string | undefined, required: string): boolean {
	if (!granted) return false;
	if (required === "read") return granted === "read" || WRITE.has(granted);
	return WRITE.has(granted);
}

function formatPermissions(permissions: Record<string, string> | undefined): string {
	if (!permissions) return "none reported";
	return Object.entries(permissions)
		.map(([name, level]) => `${name}: ${level}`)
		.sort()
		.join(", ");
}

export interface DoctorOptions {
	config: AppConfig;
	app: GitHubClient;
	models: Models;
	repos: string[];
	installation(client: GitHubClient, repo: string): Promise<number | null>;
	client(installationId: number): GitHubClient;
}

type RecordCheck = (level: CheckLevel, title: string, detail: string) => void;

async function checkApp(options: DoctorOptions, record: RecordCheck): Promise<void> {
	try {
		const { data } = await options.app.request("GET /app");
		const app = data as {
			slug?: string;
			permissions?: Record<string, string>;
			events?: string[];
		};
		record("ok", "app credentials", `authenticated as ${app.slug ?? "unknown"}`);
		if (app.slug && app.slug !== options.config.appSlug) {
			record(
				"fail",
				"app slug",
				`PIG_APP_SLUG is "${options.config.appSlug}" but the app's slug is "${app.slug}". Mentions, bot self-detection, and duplicate-review detection all depend on it; set PIG_APP_SLUG=${app.slug}`,
			);
		} else if (app.slug) {
			record("ok", "app slug", `mentions use @${app.slug}`);
		}
		const permissions = app.permissions ?? {};
		const missingConfigured = REQUIRED_PERMISSIONS.filter(
			(requirement) => permissions[requirement.name] === undefined,
		);
		if (missingConfigured.length > 0) {
			const configured = REQUIRED_PERMISSIONS.filter(
				(requirement) => permissions[requirement.name] !== undefined,
			).map((requirement) => requirement.name);
			record(
				"warn",
				"app permissions declared",
				`not declared: ${missingConfigured.map((entry) => entry.name).join(", ")} (declared: ${configured.join(", ") || "none"})`,
			);
		} else {
			record("ok", "app permissions declared", formatPermissions(permissions));
		}

		// Subscribed events are the other half of a working bot: permissions let
		// PiG act, events tell it when to. A missing "Issue comment" is silent.
		const subscribed = new Set(app.events ?? []);
		const missingEvents = REQUIRED_EVENTS.filter((entry) => !subscribed.has(entry.event));
		if (missingEvents.length > 0) {
			record(
				"fail",
				"webhook events subscribed",
				`missing ${missingEvents
					.map((entry) => `${entry.label} (${entry.event})`)
					.join(", ")} — enable them under "Subscribe to events" in the App settings`,
			);
		} else {
			record(
				"ok",
				"webhook events subscribed",
				REQUIRED_EVENTS.map((entry) => entry.event).join(", "),
			);
		}
	} catch (error) {
		record("fail", "app credentials", `GET /app failed: ${describe(error)}`);
	}
}

async function checkInstallations(options: DoctorOptions, record: RecordCheck): Promise<void> {
	try {
		const response = await options.app.request("GET /app/installations");
		const installations = response.data as { id: number; account?: { login?: string } }[];
		record(
			installations.length > 0 ? "ok" : "warn",
			"installations",
			installations.length === 0
				? "the app is not installed anywhere yet"
				: installations.map((entry) => `${entry.account?.login ?? entry.id}`).join(", "),
		);
	} catch (error) {
		record("fail", "installations", `GET /app/installations failed: ${describe(error)}`);
	}
}

async function checkRepository(
	options: DoctorOptions,
	repo: string,
	record: RecordCheck,
): Promise<void> {
	let owner: string;
	let name: string;
	try {
		({ owner, name } = splitRepository(repo));
	} catch (error) {
		record("fail", `repository ${repo}`, describe(error));
		return;
	}
	let installationId: number | null;
	try {
		installationId = await options.installation(options.app, repo);
	} catch (error) {
		record("fail", `repository ${repo}`, `installation lookup failed: ${describe(error)}`);
		return;
	}
	if (installationId === null) {
		record("fail", `repository ${repo}`, "PiG is not installed on this repository");
		return;
	}

	let token: { permissions?: Record<string, string> };
	try {
		const response = await options.app.request(
			"POST /app/installations/{installation_id}/access_tokens",
			{ installation_id: installationId },
		);
		token = response.data as { permissions?: Record<string, string> };
	} catch (error) {
		record(
			"fail",
			`repository ${repo}`,
			`could not create an installation token: ${describe(error)}`,
		);
		return;
	}

	const granted = token.permissions ?? {};
	const missing = REQUIRED_PERMISSIONS.filter(
		(requirement) => !permissionSatisfied(granted[requirement.name], requirement.level),
	);
	const excess = EXCESS_PERMISSIONS.filter(
		(perm) => granted[perm] !== undefined && granted[perm] !== "read",
	);
	if (excess.length > 0) {
		record(
			"warn",
			`excess permissions for ${repo}`,
			`PiG never uses ${excess.join(", ")}; reduce them in the App settings`,
		);
	}
	if (missing.length === 0) {
		record("ok", `permissions for ${repo}`, formatPermissions(granted));
	} else {
		record(
			"fail",
			`permissions for ${repo}`,
			`missing ${missing
				.map((entry) => `${entry.name}: ${entry.level} (${entry.why})`)
				.join("; ")} — granted: ${formatPermissions(granted)}`,
		);
	}

	try {
		const client = options.client(installationId);
		const { data } = await client.repos.get({ owner, repo: name });
		record(
			"ok",
			`repository ${repo}`,
			`default branch ${data.default_branch}${data.archived ? " (archived!)" : ""}`,
		);
		if (data.archived) {
			record("warn", `repository ${repo} archived`, "PiG rejects archived repositories");
		}
		const configFile = await client.repos
			.getContent({ owner, repo: name, path: ".pig.yml" })
			.catch(() => null);
		record(
			"ok",
			`.pig.yml for ${repo}`,
			configFile ? "present on the default branch" : "absent, defaults apply",
		);
	} catch (error) {
		record("fail", `repository ${repo}`, `cannot read the repository: ${describe(error)}`);
	}
}

async function checkModel(options: DoctorOptions, record: RecordCheck): Promise<void> {
	try {
		const resolved = await resolveModel(
			options.models,
			options.config.model ?? null,
			options.config.thinking ?? null,
		);
		record(
			"ok",
			"model",
			`${resolved.model.provider}/${resolved.model.id}${resolved.thinking ? ` (${resolved.thinking})` : ""}`,
		);
	} catch (error) {
		record(
			"fail",
			"model",
			`${describe(error)} — set a provider key, PIG_MODEL, or PIG_MODEL_GATEWAY`,
		);
	}
}

function checkWebhook(options: DoctorOptions, record: RecordCheck): void {
	if (!options.config.webhookSecret) {
		record("fail", "webhook secret", "PIG_WEBHOOK_SECRET is not set");
		return;
	}
	record(
		"ok",
		"webhook secret",
		"configured; point the app's webhook at https://<your-host>/api/github/webhooks",
	);
}

function describe(error: unknown): string {
	if (typeof error === "object" && error !== null) {
		const status = (error as { status?: unknown }).status;
		const message = (error as { message?: unknown }).message;
		if (typeof status === "number") {
			return `${status} ${typeof message === "string" ? message : ""}`.trim();
		}
		if (typeof message === "string") return message;
	}
	return String(error);
}

export async function runDoctor(options: DoctorOptions): Promise<Check[]> {
	const checks: Check[] = [];
	const record: RecordCheck = (level, title, detail) => {
		checks.push({ level, title, detail });
	};
	record(
		"ok",
		"config",
		`app id ${options.config.appId}, slug ${options.config.appSlug}, prefix ${options.config.tablePrefix || "(none)"}`,
	);
	await checkApp(options, record);
	await checkInstallations(options, record);
	for (const repo of options.repos) {
		await checkRepository(options, repo, record);
	}
	await checkModel(options, record);
	checkWebhook(options, record);
	return checks;
}

export function formatChecks(checks: readonly Check[]): string {
	const symbol: Record<CheckLevel, string> = { ok: "✓", warn: "!", fail: "✗" };
	return checks
		.map((check) => `${symbol[check.level]} ${check.title}: ${check.detail}`)
		.join("\n");
}

export function failedChecks(checks: readonly Check[]): Check[] {
	return checks.filter((check) => check.level === "fail");
}
