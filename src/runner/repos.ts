import { isRepositoryName, repoKey } from "../repositories.ts";

/**
 * Asks the Worker which repositories to serve.
 *
 * A runner holds no repository list of its own: the Worker is the only place that
 * knows what an instance serves, and it is also the only side that can decide what
 * PiG works on. A malformed answer is an error rather than a silently smaller set,
 * because serving fewer repositories would look exactly like a healthy runner.
 */
export interface ServedReposAnswer {
	repos: string[];
	/** False when the Worker could not list every installation, so the set may be short. */
	complete: boolean;
}

/** The URL the runner talks to, or a message naming what is wrong with it. */
export function parseRunnerUrl(raw: string): { url: string } | { error: string } {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return { error: `PIG_RUNNER_URL is not a URL: ${raw}` };
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		return { error: `PIG_RUNNER_URL must be http(s): ${raw}` };
	}
	return { url: raw.replace(/\/+$/, "") };
}

/** A leftover per-runner list is ignored now; say so once, at startup. */
export function legacyRepoListWarning(raw: string | undefined): string | null {
	if ((raw ?? "").trim() === "") return null;
	return "Ignoring PIG_RUNNER_REPOS: the Worker lists the repositories";
}

export async function fetchServedRepos(options: {
	pigUrl: string;
	token: string;
	fetch?: typeof fetch;
	signal?: AbortSignal;
}): Promise<ServedReposAnswer> {
	const fetchImpl = options.fetch ?? fetch;
	const baseUrl = options.pigUrl.replace(/\/+$/, "");
	const response = await fetchImpl(`${baseUrl}/api/runner/repos`, {
		headers: { authorization: `Bearer ${options.token}` },
		...(options.signal ? { signal: options.signal } : {}),
	});
	if (!response.ok) {
		throw new Error(`GET /api/runner/repos failed: ${response.status}`);
	}
	const body = (await response.json().catch(() => null)) as {
		repos?: unknown;
		complete?: unknown;
	} | null;
	const entries = Array.isArray(body?.repos) ? body.repos : null;
	if (entries === null) {
		throw new Error("GET /api/runner/repos returned no repository list");
	}
	const keys: string[] = [];
	for (const entry of entries) {
		if (!isRepositoryName(entry)) {
			throw new Error(`GET /api/runner/repos returned an invalid repository: ${String(entry)}`);
		}
		const key = repoKey(entry);
		if (!keys.includes(key)) keys.push(key);
	}
	// Only an explicit `false` means "this set may be short"; an older Worker that
	// does not say is treated as complete.
	return { repos: keys, complete: body?.complete !== false };
}
