import { dispatchIdempotencyKey, type DispatchPlanInput } from "../dispatch/plan.ts";
import type { PigApp } from "../durable/runtime-types.ts";
import { errorMessage } from "../error-text.ts";
import { json, parsePageLimit } from "../http-api.ts";
import { handleRepoAdmit } from "./webhook.ts";

export type RepoDoRuntime = Pick<
	PigApp,
	"admit" | "admitPlanned" | "dispatch" | "getJobByCommandKey" | "listJobs" | "getJob" | "activeJobs"
>;

export interface RepoDoDeps {
	runtime: RepoDoRuntime | (() => RepoDoRuntime);
	onRunnerConnect: (request: Request) => Promise<Response> | Response;
	onRunnerComplete: (request: Request) => Promise<Response> | Response;
}

interface RepoDoContext {
	runtime: RepoDoRuntime;
	onRunnerConnect: (request: Request) => Promise<Response> | Response;
	onRunnerComplete: (request: Request) => Promise<Response> | Response;
	request: Request;
	url: URL;
}

type RepoDoHandler = (context: RepoDoContext) => Promise<Response> | Response;

async function handleRepoDispatch({ request, runtime }: RepoDoContext): Promise<Response> {
	const input = (await request.json()) as DispatchPlanInput;
	const result = await runtime.dispatch(input);
	return json(result.body, result.status);
}

async function handleRepoJobByKey({ url, runtime }: RepoDoContext): Promise<Response> {
	const key = url.searchParams.get("key");
	if (!key) {
		return json({ error: "key is required" }, 400);
	}
	const detail = await runtime.getJobByCommandKey(dispatchIdempotencyKey(key));
	return detail ? json(detail) : json({ error: "job not found" }, 404);
}

async function handleRepoJobs({ url, runtime }: RepoDoContext): Promise<Response> {
	const repo = url.searchParams.get("repo");
	if (!repo) {
		return json({ error: "repo is required" }, 400);
	}
	const limit = parsePageLimit(url.searchParams.get("limit"));
	return json({ jobs: await runtime.listJobs(repo, limit) });
}

async function handleRepoJob({ url, runtime }: RepoDoContext): Promise<Response> {
	const repo = url.searchParams.get("repo");
	const id = url.searchParams.get("id");
	if (!repo || !id) {
		return json({ error: "repo and id are required" }, 400);
	}
	const detail = await runtime.getJob(id, repo);
	return detail ? json(detail) : json({ error: "job not found" }, 404);
}

async function handleRepoHealth({ runtime }: RepoDoContext): Promise<Response> {
	return json({ ok: true, activeJobs: await runtime.activeJobs() });
}

const REPO_DO_HANDLERS = new Map<string, RepoDoHandler>([
	["GET /runner/connect", ({ request, onRunnerConnect }) => onRunnerConnect(request)],
	["POST /admit", ({ request, runtime }) => handleRepoAdmit(request, runtime)],
	["POST /runner/complete", ({ request, onRunnerComplete }) => onRunnerComplete(request)],
	["POST /dispatch", handleRepoDispatch],
	["GET /job-key", handleRepoJobByKey],
	["GET /jobs", handleRepoJobs],
	["GET /job", handleRepoJob],
	["GET /health", handleRepoHealth],
]);

/** Internal HTTP dispatcher for `RepoDurableObject`; requests arrive pre-authenticated from the Worker. */
export async function handleRepoDoRequest(
	request: Request,
	deps: RepoDoDeps,
): Promise<Response> {
	const url = new URL(request.url);
	const handler = REPO_DO_HANDLERS.get(`${request.method} ${url.pathname}`);
	if (!handler) {
		return json({ error: "not found" }, 404);
	}
	try {
		const runtime = typeof deps.runtime === "function" ? deps.runtime() : deps.runtime;
		return await handler({ ...deps, runtime, request, url });
	} catch (error) {
		return json({ error: errorMessage(error) }, 500);
	}
}
