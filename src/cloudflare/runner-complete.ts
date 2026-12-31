import { asRecord } from "../json.ts";
import { isRepositoryName, repoKey } from "../repositories.ts";
import { bearerEquals } from "../webcrypto-auth.ts";

export interface RunnerForwardEnv<Id = unknown> {
	PIG_RUNNER_TOKEN?: string | undefined;
	REPOS: {
		idFromName(name: string): Id;
		get(id: Id): {
			fetch(
				input: string,
				init?: {
					method?: string;
					headers?: Record<string, string>;
					body?: RequestInit["body"];
				},
			): Promise<Response>;
		};
	};
}

export interface RunnerCompleteBridge {
	complete(callId: string, result: unknown, error: string | null): Promise<boolean>;
}

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

/**
 * The outbound runner reports to the Worker because a Durable Object has no
 * address of its own; the repository decides which DO receives the result.
 *
 * When `repo` is provided via query parameter (`?repo=owner/name`) or header
 * (`x-pig-repo`), forward the raw request body directly without parsing or
 * re-stringifying large completion payloads, along with the normalized
 * `x-pig-repo` header so the DO can verify `body.repo` agreement when it
 * parses the JSON once. Older runners that send `repo` only in the JSON body
 * fall back to reading the raw text once to extract `repo` and still forward
 * the original raw text without re-stringifying.
 */
export async function handleRunner<Id>(
	request: Request,
	env: RunnerForwardEnv<Id>,
	path: string,
	url = new URL(request.url),
): Promise<Response> {
	const expected = env.PIG_RUNNER_TOKEN?.trim();
	if (!expected) return json({ error: "no runner is configured" }, 404);
	if (!bearerEquals(request.headers.get("authorization"), expected)) {
		return json({ error: "unauthorized" }, 401);
	}

	const headerOrQueryRepo = url.searchParams.get("repo") ?? request.headers.get("x-pig-repo");
	const contentType = request.headers.get("content-type") ?? "application/json";

	if (headerOrQueryRepo !== null) {
		if (!isRepositoryName(headerOrQueryRepo)) {
			return json({ error: "repo must be owner/name" }, 400);
		}
		const normalizedRepo = repoKey(headerOrQueryRepo);
		const stub = env.REPOS.get(env.REPOS.idFromName(normalizedRepo));
		return stub.fetch(`https://pig-do${path}`, {
			method: "POST",
			headers: {
				"content-type": contentType,
				"x-pig-repo": normalizedRepo,
			},
			body: request.body,
		});
	}

	const rawBody = await request.text();
	let parsed: { repo?: unknown } | null = null;
	try {
		parsed = JSON.parse(rawBody) as { repo?: unknown } | null;
	} catch {
		parsed = null;
	}
	const repo = parsed?.repo;
	if (!isRepositoryName(repo)) return json({ error: "repo must be owner/name" }, 400);
	const normalizedRepo = repoKey(repo);
	const stub = env.REPOS.get(env.REPOS.idFromName(normalizedRepo));
	return stub.fetch(`https://pig-do${path}`, {
		method: "POST",
		headers: {
			"content-type": contentType,
			"x-pig-repo": normalizedRepo,
		},
		body: rawBody,
	});
}

/**
 * Handles `POST /runner/complete` inside `RepoDurableObject`.
 *
 * Parses the completion JSON once, returning HTTP 400 for malformed JSON,
 * non-object payloads, missing `callId`, or a `body.repo` that disagrees with
 * the routed `x-pig-repo` header.
 */
export async function handleRunnerComplete(
	request: Request,
	bridge: RunnerCompleteBridge | null,
): Promise<Response> {
	if (!bridge) {
		return json({ error: "this PiG does not accept an outbound runner" }, 404);
	}
	let parsed: unknown;
	try {
		parsed = await request.json();
	} catch {
		return json({ error: "invalid JSON body" }, 400);
	}
	const body = asRecord(parsed);
	if (!body) {
		return json({ error: "request body must be a JSON object" }, 400);
	}
	const expectedRepo = request.headers.get("x-pig-repo");
	if (expectedRepo !== null && body.repo !== undefined) {
		if (!isRepositoryName(body.repo) || repoKey(body.repo) !== repoKey(expectedRepo)) {
			return json({ error: "body.repo does not match routed repository" }, 400);
		}
	}
	const callId = typeof body.callId === "string" ? body.callId : "";
	if (callId === "") {
		return json({ error: "callId is required" }, 400);
	}
	const error = typeof body.error === "string" ? body.error : null;
	const settled = await bridge.complete(callId, body.result ?? null, error);
	// No waiter means the attempt that asked is gone; the answer is not an
	// error the runner can act on.
	return json(settled ? { ok: true } : { ok: true, ignored: true });
}
