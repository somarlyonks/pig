import type { ExportedHandler } from "@cloudflare/workers-types";
import { PIG_CAPABILITIES } from "../dispatch/capabilities.ts";
import { parseDispatchEnvelope } from "../dispatch/input.ts";
import { dispatchRepository, isValidDispatchKey } from "../dispatch/plan.ts";
import {
	ILINK_ROUTE_PREFIX,
	ilinkDoRequest,
	routeIlinkRequest,
} from "../ilink/http.ts";
import { isRepositoryName, repoKey } from "../repositories.ts";
import { RUNNER_MODEL_PROXY_PREFIX } from "../durable/runner-brief.ts";
import { r2MediaStore } from "./do-host.ts";
import { handleRunner } from "./runner-complete.ts";
import { createRunnerReposHandler } from "./runner-repos.ts";
import {
	json,
	readBoundedJsonBody,
	requireAdminBearer,
	requireRunnerBearer,
} from "../http-api.ts";
import type { CloudflareEnv } from "./env.ts";
import type { RepoNamespace } from "./http.ts";
import { IlinkDurableObject } from "./ilink-do.ts";
import { handleRunnerModelProxy } from "./model-proxy.ts";
import { RepoDurableObject } from "./repo-do.ts";
import { handleWebhook } from "./webhook.ts";
import { errorMessage } from "../error-text.ts";

type WorkerFetchHandler = NonNullable<ExportedHandler<CloudflareEnv>["fetch"]>;
type WorkerResponse = Awaited<ReturnType<WorkerFetchHandler>>;

const handleRunnerRepos = createRunnerReposHandler();

/**
 * Bridges `@cloudflare/workers-types` and standard Fetch `Request`/`Response`
 * types at the Worker entry boundary so route handlers stay portable.
 */
function adaptWorkerFetch(
	handler: (request: Request, env: CloudflareEnv) => Promise<Response>,
): WorkerFetchHandler {
	return (request, env) =>
		handler(request as unknown as Request, env) as unknown as Promise<WorkerResponse>;
}

function asRepoNamespace(namespace: CloudflareEnv["REPOS"]): RepoNamespace {
	return namespace as unknown as RepoNamespace;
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

async function handleRunnerConnect(request: Request, env: CloudflareEnv, url: URL): Promise<Response> {
	const denied = await requireRunnerBearer(request, env.PIG_RUNNER_TOKEN);
	if (denied) return denied;
	if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
		return json({ error: "expected WebSocket upgrade" }, 426);
	}
	const repo = url.searchParams.get("repo");
	if (!isRepositoryName(repo)) return json({ error: "repo must be owner/name" }, 400);
	return stubFor(env, repo).fetch(new Request("https://pig-do/runner/connect", request));
}

async function handleDispatch(request: Request, env: CloudflareEnv): Promise<Response> {
	const body = await readBoundedJsonBody(request);
	if (!body.ok) return body.response;
	const parsed = parseDispatchEnvelope({
		value: body.value,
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
	const denied = await requireAdminBearer(request, env.PIG_ADMIN_TOKEN);
	if (denied) return denied;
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

async function handleWorkerRequest(request: Request, env: CloudflareEnv): Promise<Response> {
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
			return await handleWebhook(request, {
				...env,
				REPOS: asRepoNamespace(env.REPOS),
			});
		}
		if (request.method === "GET" && url.pathname === "/api/capabilities") {
			const denied = await requireAdminBearer(request, env.PIG_ADMIN_TOKEN);
			if (denied) return denied;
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
			return await handleRunner(
				request,
				{
					...env,
					REPOS: asRepoNamespace(env.REPOS),
				},
				url.pathname.slice("/api".length),
				url,
			);
		}
		if (url.pathname.startsWith(RUNNER_MODEL_PROXY_PREFIX)) {
			return await handleRunnerModelProxy(request, env, url);
		}
		if (url.pathname === "/api/dispatch") {
			if (request.method !== "POST") {
				return json({ error: "method not allowed" }, 405);
			}
			const denied = await requireAdminBearer(request, env.PIG_ADMIN_TOKEN);
			if (denied) return denied;
			return await handleDispatch(request, env);
		}
		if (url.pathname.startsWith(ILINK_ROUTE_PREFIX)) {
			const namespace = env.ILINK;
			if (!namespace) return json({ error: "not found" }, 404);
			return await routeIlinkRequest(request, url, {
				secret: env.PIG_ILINK_SECRET,
				adminToken: env.PIG_ADMIN_TOKEN,
				now: () => Date.now(),
				...(env.ILINK_MEDIA ? { media: r2MediaStore(env.ILINK_MEDIA) } : {}),
				forward: (account, operation, forward) => {
					const stub = namespace.get(namespace.idFromName(account));
					return stub.fetch(ilinkDoRequest(operation, forward));
				},
			});
		}
		if (url.pathname === "/api/jobs" || url.pathname.startsWith("/api/jobs/")) {
			if (request.method !== "GET") {
				return json({ error: "method not allowed" }, 405);
			}
			return await handleAdmin(request, env, url);
		}
		return json({ error: "not found" }, 404);
	} catch (error) {
		return json(
			{ error: errorMessage(error) },
			500,
		);
	}
}

const worker: ExportedHandler<CloudflareEnv> = {
	fetch: adaptWorkerFetch(handleWorkerRequest),
};

export { IlinkDurableObject, RepoDurableObject };
export default worker;
