import type { ExportedHandler } from "@cloudflare/workers-types";
import { PIG_CAPABILITIES } from "../dispatch/capabilities.ts";
import { parseServedRepos } from "../config.ts";
import { parseDispatchEnvelope } from "../dispatch/input.ts";
import { dispatchIdempotencyKey, dispatchRepository, isValidDispatchKey } from "../dispatch/plan.ts";
import {
	ILINK_ROUTE_PREFIX,
	ilinkDoRequest,
	routeIlinkRequest,
} from "../ilink/http.ts";
import { isRepositoryName, repoKey } from "../repositories.ts";
import { extractRepository } from "../webhooks/extract.ts";
import { verifyWebhookSignatureWebCrypto } from "../webhooks/verify-webcrypto.ts";
import { RUNNER_MODEL_PROXY_PREFIX } from "../durable/runner-brief.ts";
import { createGitHubClients } from "../github/app.ts";
import { resolveServedRepos } from "../github/served-repos.ts";
import { cloudflareConfig } from "./config.ts";
import { r2MediaStore } from "./do-host.ts";
import { createConsoleLogger } from "./logger.ts";
import { answerRunnerRepos, type ServedReposCache } from "./runner-repos.ts";
import { bearerEquals } from "./tokens.ts";
import type { CloudflareEnv } from "./env.ts";
import { IlinkDurableObject } from "./ilink-do.ts";
import { handleRunnerModelProxy } from "./model-proxy.ts";
import { RepoDurableObject } from "./repo-do.ts";
import { errorMessage } from "../error-text.ts";

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

function isAdmin(request: Request, token: string | undefined): boolean {
	if (!token) return false;
	return bearerEquals(request.headers.get("authorization"), token);
}

let servedReposCache: ServedReposCache | null = null;

async function handleRunnerRepos(request: Request, env: CloudflareEnv): Promise<Response> {
	const answer = await answerRunnerRepos({
		method: request.method,
		authorization: request.headers.get("authorization"),
		runnerToken: env.PIG_RUNNER_TOKEN,
		claimed: () => parseServedRepos(env.PIG_REPOS),
		// Only the enumeration branch needs the App key, so an unauthenticated probe
		// cannot make a Worker with a broken key look like a broken Worker.
		enumerate: async () => {
			const config = cloudflareConfig(env);
			const logger = createConsoleLogger("info");
			return resolveServedRepos({ clients: createGitHubClients(config, logger), logger });
		},
		now: Date.now(),
		cache: servedReposCache,
	});
	servedReposCache = answer.cache;
	return json(answer.body, answer.status);
}

/**
 * Every repository-scoped route resolves its object here, so the canonical key
 * is applied at the one place that can route to the wrong object: a webhook
 * carries GitHub's `full_name`, while a console dispatch, an admin query, or a
 * runner's own request carries whatever spelling its caller chose.
 */
function stubFor(env: CloudflareEnv, repo: string) {
	return env.REPOS.get(env.REPOS.idFromName(repoKey(repo)));
}

async function handleWebhook(request: Request, env: CloudflareEnv): Promise<Response> {
	const body = await request.arrayBuffer();
	const signature = request.headers.get("x-hub-signature-256");
	if (!(await verifyWebhookSignatureWebCrypto(env.PIG_WEBHOOK_SECRET, body, signature))) {
		return json({ error: "invalid signature" }, 401);
	}
	const event = request.headers.get("x-github-event");
	const deliveryId = request.headers.get("x-github-delivery");
	if (!event || !deliveryId) {
		return json({ error: "missing GitHub webhook headers" }, 400);
	}
	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(body));
	} catch {
		return json({ error: "invalid JSON payload" }, 400);
	}
	const repo = extractRepository(payload);
	if (!repo) {
		return json({ ok: true, jobId: null, ignored: "no repository" }, 202);
	}
	return stubFor(env, repo).fetch("https://pig-do/admit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ event, deliveryId, payload }),
	});
}

/**
 * The outbound runner reports to the Worker because a Durable Object has no
 * address of its own; the repository decides which DO receives the result.
 */
async function handleRunner(request: Request, env: CloudflareEnv, path: string): Promise<Response> {
	const expected = env.PIG_RUNNER_TOKEN?.trim();
	if (!expected) return json({ error: "no runner is configured" }, 404);
	if (!bearerEquals(request.headers.get("authorization"), expected)) {
		return json({ error: "unauthorized" }, 401);
	}
	const body = (await request.json().catch(() => null)) as { repo?: unknown } | null;
	const repo = body?.repo;
	if (!isRepositoryName(repo)) return json({ error: "repo must be owner/name" }, 400);
	return stubFor(env, repo).fetch(`https://pig-do${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function handleRunnerConnect(request: Request, env: CloudflareEnv, url: URL): Promise<Response> {
	const expected = env.PIG_RUNNER_TOKEN?.trim();
	if (!expected) return json({ error: "no runner is configured" }, 404);
	if (!bearerEquals(request.headers.get("authorization"), expected)) {
		return json({ error: "unauthorized" }, 401);
	}
	if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
		return json({ error: "expected WebSocket upgrade" }, 426);
	}
	const repo = url.searchParams.get("repo");
	if (!isRepositoryName(repo)) return json({ error: "repo must be owner/name" }, 400);
	return stubFor(env, repo).fetch(new Request("https://pig-do/runner/connect", request));
}

async function handleDispatch(request: Request, env: CloudflareEnv): Promise<Response> {
	const parsed = parseDispatchEnvelope({
		value: await request.json(),
		now: Date.now(),
	});
	if (!parsed.ok) return json({ error: parsed.error }, 400);
	const repo = dispatchRepository(parsed.input.params);
	if (!repo) return json({ error: "params.repo must be owner/name" }, 400);
	return stubFor(env, repo).fetch("https://pig-do/dispatch", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(parsed.input),
	});
}

async function handleAdmin(request: Request, env: CloudflareEnv, url: URL): Promise<Response> {
	if (!isAdmin(request, env.PIG_ADMIN_TOKEN)) {
		return json({ error: "not found" }, env.PIG_ADMIN_TOKEN ? 401 : 404);
	}
	const repo = url.searchParams.get("repo");
	if (!repo) {
		return json(
			{
				error:
					"repo query parameter is required: Cloudflare state is partitioned per repository, so it is also needed with dispatchKey",
			},
			400,
		);
	}
	if (!isRepositoryName(repo)) return json({ error: "repo must be owner/name" }, 400);
	const stub = stubFor(env, repo);
	const dispatchKey = url.searchParams.get("dispatchKey");
	if (url.pathname === "/api/jobs" && dispatchKey !== null) {
		if (!isValidDispatchKey(dispatchKey)) {
			return json({ error: "invalid dispatchKey" }, 400);
		}
		return stub.fetch(
			`https://pig-do/job-key?key=${encodeURIComponent(dispatchKey)}`,
		);
	}
	if (url.pathname === "/api/jobs") {
		const limit = url.searchParams.get("limit") ?? "20";
		return stub.fetch(
			`https://pig-do/jobs?repo=${encodeURIComponent(repo)}&limit=${encodeURIComponent(limit)}`,
		);
	}
	const id = url.pathname.slice("/api/jobs/".length);
	return stub.fetch(
		`https://pig-do/job?repo=${encodeURIComponent(repo)}&id=${encodeURIComponent(id)}`,
	);
}

const worker: ExportedHandler<CloudflareEnv> = {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		try {
			if (request.method === "GET" && url.pathname === "/healthz") {
				return json({ ok: true, host: "cloudflare" });
			}
			if (request.method === "GET" && url.pathname === "/") {
				return json({ name: "PiG", description: "Pi-durable In GitHub" });
			}
			if (url.pathname === "/api/github/webhooks") {
				if (request.method !== "POST") {
					return json({ error: "method not allowed" }, 405);
				}
				return await handleWebhook(request, env);
			}
			if (request.method === "GET" && url.pathname === "/api/capabilities") {
				if (!isAdmin(request, env.PIG_ADMIN_TOKEN)) {
					return json({ error: "not found" }, env.PIG_ADMIN_TOKEN ? 401 : 404);
				}
				return json({
					worker: { name: "PiG", version: "cloudflare" },
					capabilities: PIG_CAPABILITIES,
				});
			}
			if (url.pathname === "/api/runner/repos") {
				return await handleRunnerRepos(request, env);
			}
			if (url.pathname === "/api/runner/connect") {
				if (request.method !== "GET") {
					return json({ error: "method not allowed" }, 405);
				}
				return await handleRunnerConnect(request, env, url);
			}
			if (url.pathname === "/api/runner/complete") {
				if (request.method !== "POST") {
					return json({ error: "method not allowed" }, 405);
				}
				return await handleRunner(request, env, url.pathname.slice("/api".length));
			}
			if (url.pathname.startsWith(RUNNER_MODEL_PROXY_PREFIX)) {
				return (await handleRunnerModelProxy(
					request as unknown as Request,
					env,
					url,
				)) as unknown as ReturnType<NonNullable<ExportedHandler<CloudflareEnv>["fetch"]>>;
			}
			if (url.pathname === "/api/dispatch") {
				if (request.method !== "POST") {
					return json({ error: "method not allowed" }, 405);
				}
				if (!isAdmin(request, env.PIG_ADMIN_TOKEN)) {
					return json({ error: "not found" }, env.PIG_ADMIN_TOKEN ? 401 : 404);
				}
				return await handleDispatch(request, env);
			}
			if (url.pathname.startsWith(ILINK_ROUTE_PREFIX)) {
				const namespace = env.ILINK;
				if (!namespace) return json({ error: "not found" }, 404);
				return (await routeIlinkRequest(request as unknown as Request, url, {
					secret: env.PIG_ILINK_SECRET,
					adminToken: env.PIG_ADMIN_TOKEN,
					now: () => Date.now(),
					...(env.ILINK_MEDIA ? { media: r2MediaStore(env.ILINK_MEDIA) } : {}),
					forward: (account, operation, forward) => {
						const stub = namespace.get(namespace.idFromName(account));
						return stub.fetch(
							ilinkDoRequest(operation, forward) as unknown as Parameters<typeof stub.fetch>[0],
						) as unknown as Promise<Response>;
					},
				})) as unknown as ReturnType<NonNullable<ExportedHandler<CloudflareEnv>["fetch"]>>;
			}
			if (
				request.method === "GET" &&
				(url.pathname === "/api/jobs" || url.pathname.startsWith("/api/jobs/"))
			) {
				return await handleAdmin(request, env, url);
			}
			return json({ error: "not found" }, 404);
		} catch (error) {
			return json(
				{ error: errorMessage(error) },
				500,
			);
		}
	},
};

export { IlinkDurableObject, RepoDurableObject };
export default worker;
