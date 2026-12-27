import { isRepositoryName, repoKey } from "../repositories.ts";
import { bearerEquals } from "./tokens.ts";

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

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

/**
 * The outbound runner reports to the Worker because a Durable Object has no
 * address of its own; the repository decides which DO receives the result.
 *
 * When `repo` is provided via query parameter (`?repo=owner/name`) or header
 * (`x-pig-repo`), forward the raw request body directly without parsing or
 * re-stringifying large completion payloads. Older runners that send `repo`
 * only in the JSON body fall back to reading the raw text once to extract
 * `repo` and still forward the original raw text without re-stringifying.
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
		const stub = env.REPOS.get(env.REPOS.idFromName(repoKey(headerOrQueryRepo)));
		return stub.fetch(`https://pig-do${path}`, {
			method: "POST",
			headers: { "content-type": contentType },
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
	const stub = env.REPOS.get(env.REPOS.idFromName(repoKey(repo)));
	return stub.fetch(`https://pig-do${path}`, {
		method: "POST",
		headers: { "content-type": contentType },
		body: rawBody,
	});
}
