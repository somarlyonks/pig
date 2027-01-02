import type { ExportedHandler } from "@cloudflare/workers-types";
import { dispatchRepository, type DispatchPlanInput } from "../dispatch/plan.ts";
import { RUNNER_MODEL_PROXY_PREFIX } from "../durable/runner-brief.ts";
import { errorMessage } from "../error-text.ts";
import { json, requireRunnerBearer } from "../http-api.ts";
import {
	createFetchRouter,
	createSharedApiRoutes,
	type RouteDefinition,
	type SharedApiHost,
} from "../http-router.ts";
import { ILINK_ROUTE_PREFIX, routeIlinkRequest } from "../ilink/http.ts";
import { ilinkDoRequest } from "../ilink/wire.ts";
import { isRepositoryName, repoKey } from "../repositories.ts";
import { r2MediaStore } from "./do-host.ts";
import type { CloudflareEnv } from "./env.ts";
import type { RepoNamespace } from "./http.ts";
import { IlinkDurableObject } from "./ilink-do.ts";
import { handleRunnerModelProxy } from "./model-proxy.ts";
import { RepoDurableObject } from "./repo-do.ts";
import { handleRunner } from "./runner-complete.ts";
import { createRunnerReposHandler } from "./runner-repos.ts";
import { handleWebhook } from "./webhook.ts";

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

async function handleRunnerConnect(
	request: Request,
	env: CloudflareEnv,
	url: URL,
): Promise<Response> {
	const denied = await requireRunnerBearer(request, env.PIG_RUNNER_TOKEN);
	if (denied) return denied;
	if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
		return json({ error: "expected WebSocket upgrade" }, 426);
	}
	const repo = url.searchParams.get("repo");
	if (!isRepositoryName(repo)) return json({ error: "repo must be owner/name" }, 400);
	return stubFor(env, repo).fetch(new Request("https://pig-do/runner/connect", request));
}

function validateCloudflareJobsRepo(repo: string | null): Response | null {
	if (!repo) {
		return json(
			{
				error:
					"repo query parameter is required: Cloudflare state is partitioned per repository, so it is also needed with dispatchKey",
			},
			400,
		);
	}
	if (!isRepositoryName(repo)) {
		return json({ error: "repo must be owner/name" }, 400);
	}
	return null;
}

function handleIlinkRoute(request: Request, env: CloudflareEnv, url: URL): Promise<Response> {
	const namespace = env.ILINK;
	if (!namespace) return Promise.resolve(json({ error: "not found" }, 404));
	return routeIlinkRequest(request, url, {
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

function createCloudflareApiHost(env: CloudflareEnv, repos: RepoNamespace): SharedApiHost {
	return {
		adminToken: env.PIG_ADMIN_TOKEN,
		webhookSecret: env.PIG_WEBHOOK_SECRET,
		workerVersion: "cloudflare",
		health: () => ({ ok: true, host: "cloudflare" }),
		root: () => ({ name: "PiG", description: "Pi-durable In GitHub" }),
		dispatch: async (input: DispatchPlanInput) => {
			const repo = dispatchRepository(input.params);
			if (!repo) return json({ error: "params.repo must be owner/name" }, 400);
			return stubFor(env, repo).fetch("https://pig-do/dispatch", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(input),
			});
		},
		validateJobsRepo: validateCloudflareJobsRepo,
		getJobByDispatchKey: (dispatchKey, repo) =>
			stubFor(env, repo!).fetch(`https://pig-do/job-key?key=${encodeURIComponent(dispatchKey)}`),
		listJobs: (repo, limit) =>
			stubFor(env, repo).fetch(
				`https://pig-do/jobs?repo=${encodeURIComponent(repo)}&limit=${encodeURIComponent(String(limit))}`,
			),
		getJob: (id, repo) =>
			stubFor(env, repo!).fetch(
				`https://pig-do/job?repo=${encodeURIComponent(repo!)}&id=${encodeURIComponent(id)}`,
			),
		admitWebhook: (webhook) => handleWebhook(webhook, { ...env, REPOS: repos }),
	};
}

function createWorkerRouter(env: CloudflareEnv): (request: Request) => Promise<Response> {
	const repos = asRepoNamespace(env.REPOS);
	const cloudflareRoutes: RouteDefinition[] = [
		{
			path: "/api/runner/repos",
			handler: ({ request }) => handleRunnerRepos(request, env),
		},
		{
			path: "/api/runner/connect",
			methods: ["GET"],
			handler: ({ request, url }) => handleRunnerConnect(request, env, url),
		},
		{
			path: "/api/runner/complete",
			methods: ["POST"],
			handler: ({ request, url }) =>
				handleRunner(request, { ...env, REPOS: repos }, url.pathname.slice("/api".length), url),
		},
		{
			path: RUNNER_MODEL_PROXY_PREFIX,
			prefix: true,
			handler: ({ request, url }) => handleRunnerModelProxy(request, env, url),
		},
		{
			path: ILINK_ROUTE_PREFIX,
			prefix: true,
			handler: ({ request, url }) => handleIlinkRoute(request, env, url),
		},
	];
	return createFetchRouter([...createSharedApiRoutes(createCloudflareApiHost(env, repos)), ...cloudflareRoutes]);
}

async function handleWorkerRequest(request: Request, env: CloudflareEnv): Promise<Response> {
	try {
		return await createWorkerRouter(env)(request);
	} catch (error) {
		return json({ error: errorMessage(error) }, 500);
	}
}

const worker: ExportedHandler<CloudflareEnv> = {
	fetch: adaptWorkerFetch(handleWorkerRequest),
};

export { IlinkDurableObject, RepoDurableObject };
export default worker;
