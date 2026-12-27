import { parseServedRepos, type AppConfig } from "../config.ts";
import { createGitHubClients, type GitHubClients } from "../github/app.ts";
import { resolveServedRepos, type ServedRepos } from "../github/served-repos.ts";
import type { Logger } from "../logger.ts";
import { cloudflareConfig } from "./config.ts";
import type { CloudflareEnv } from "./env.ts";
import { createConsoleLogger } from "./logger.ts";
import { bearerEquals } from "./tokens.ts";

/** Enumerating installations is a handful of HTTPS calls; a runner asks once a minute. */
const CACHE_MS = 60_000;

export interface ServedReposCache {
	at: number;
	repos: string[];
	complete: boolean;
}

export interface RunnerReposInFlight {
	current: {
		at: number;
		promise: Promise<ServedRepos>;
	} | null;
}

export interface RunnerReposAnswer {
	status: number;
	body: Record<string, unknown>;
	cache: ServedReposCache | null;
}

const defaultInFlight: RunnerReposInFlight = { current: null };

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
	enumerate: () => Promise<ServedRepos>;
	now: number;
	cache: ServedReposCache | null;
	inFlight?: RunnerReposInFlight;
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
	const inFlight = options.inFlight ?? defaultInFlight;
	let entry = inFlight.current;
	if (!entry) {
		entry = {
			at: options.now,
			promise: (async () => options.enumerate())(),
		};
		inFlight.current = entry;
	}
	try {
		const { repos, complete } = await entry.promise;
		return {
			status: 200,
			body: { repos, source: "installations", complete },
			// A partial answer is cached too: the next minute would only repeat the same
			// failing call, and the runner already knows to keep what it serves.
			cache: { at: entry.at, repos, complete },
		};
	} finally {
		if (inFlight.current === entry) {
			inFlight.current = null;
		}
	}
}

interface CachedGitHubClients {
	appId: number;
	privateKey: string;
	clients: GitHubClients;
}

export interface RunnerReposHandlerOptions {
	now?: () => number;
	createClients?: (
		config: Pick<AppConfig, "appId" | "privateKey">,
		logger?: Logger,
	) => GitHubClients;
	resolveRepos?: typeof resolveServedRepos;
	logger?: Logger;
}

export function createRunnerReposHandler(options?: RunnerReposHandlerOptions) {
	let cache: ServedReposCache | null = null;
	let cachedClients: CachedGitHubClients | null = null;
	const inFlight: RunnerReposInFlight = { current: null };

	const getClients = (
		config: Pick<AppConfig, "appId" | "privateKey">,
		logger: Logger,
	): GitHubClients => {
		if (
			cachedClients &&
			cachedClients.appId === config.appId &&
			cachedClients.privateKey === config.privateKey
		) {
			return cachedClients.clients;
		}
		const clients = (options?.createClients ?? createGitHubClients)(config, logger);
		cachedClients = {
			appId: config.appId,
			privateKey: config.privateKey,
			clients,
		};
		return clients;
	};

	return async function handleRunnerRepos(
		request: Request,
		env: CloudflareEnv,
	): Promise<Response> {
		const answer = await answerRunnerRepos({
			method: request.method,
			authorization: request.headers.get("authorization"),
			runnerToken: env.PIG_RUNNER_TOKEN,
			claimed: () => parseServedRepos(env.PIG_REPOS),
			// Only the enumeration branch needs the App key, so an unauthenticated probe
			// cannot make a Worker with a broken key look like a broken Worker.
			enumerate: async () => {
				const config = cloudflareConfig(env);
				const logger = options?.logger ?? createConsoleLogger("info");
				const clients = getClients(config, logger);
				return (options?.resolveRepos ?? resolveServedRepos)({ clients, logger });
			},
			now: (options?.now ?? Date.now)(),
			cache,
			inFlight,
		});
		if (answer.cache && (!cache || answer.cache.at >= cache.at)) {
			cache = answer.cache;
		}
		return Response.json(answer.body, { status: answer.status });
	};
}
