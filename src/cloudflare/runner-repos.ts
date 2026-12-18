import { bearerEquals } from "./tokens.ts";

/** Enumerating installations is a handful of HTTPS calls; a runner asks once a minute. */
const CACHE_MS = 60_000;

export interface ServedReposCache {
	at: number;
	repos: string[];
	complete: boolean;
}

export interface RunnerReposAnswer {
	status: number;
	body: Record<string, unknown>;
	cache: ServedReposCache | null;
}

/**
 * A runner has to name the repository of every socket it opens, and a Worker
 * cannot dial it, so the runner asks here instead of carrying its own list. The
 * answer is the instance's claim when it has one, otherwise the repositories the
 * App is installed on — the same set admission accepts.
 *
 * `enumerate` is a thunk because it builds GitHub clients from the App key: an
 * unauthenticated probe, or an instance with a claim, must not pay for that, and
 * a Worker missing its key must still answer 401 rather than blow up.
 */
export async function answerRunnerRepos(options: {
	method: string;
	authorization: string | null;
	runnerToken: string | undefined;
	/** Lazily, so an unauthenticated probe never parses (or trips over) the claim. */
	claimed: () => readonly string[];
	enumerate: () => Promise<{ repos: string[]; complete: boolean }>;
	now: number;
	cache: ServedReposCache | null;
}): Promise<RunnerReposAnswer> {
	const expected = options.runnerToken?.trim();
	if (!expected) {
		return { status: 404, body: { error: "no runner is configured" }, cache: options.cache };
	}
	if (!bearerEquals(options.authorization, expected)) {
		return { status: 401, body: { error: "unauthorized" }, cache: options.cache };
	}
	if (options.method !== "GET") {
		return { status: 405, body: { error: "method not allowed" }, cache: options.cache };
	}
	const claimed = options.claimed();
	if (claimed.length > 0) {
		return {
			status: 200,
			body: { repos: claimed, source: "claim", complete: true },
			cache: options.cache,
		};
	}
	if (options.cache && options.now - options.cache.at < CACHE_MS) {
		return {
			status: 200,
			body: {
				repos: options.cache.repos,
				source: "installations",
				complete: options.cache.complete,
			},
			cache: options.cache,
		};
	}
	const { repos, complete } = await options.enumerate();
	return {
		status: 200,
		body: { repos, source: "installations", complete },
		// A partial answer is cached too: the next minute would only repeat the same
		// failing call, and the runner already knows to keep what it serves.
		cache: { at: options.now, repos, complete },
	};
}
