import type { Logger } from "../logger.ts";
import type { RunnerBriefExecutorHandle } from "./brief-runtime.ts";
import { BriefRuntimeOwner, createCallHandler, reportCompletion } from "./call-handler.ts";
import { RepoSocketPool, runDynamicRepoLoop } from "./repo-pool.ts";
import {
	runRepoSocket,
	runnerWebSocketUrl,
	type RunnerSocket,
	type SleepFn,
} from "./repo-socket.ts";

export { reportCompletion, runnerWebSocketUrl, type RunnerSocket };

interface RunnerSessionBase {
	pigUrl: string;
	token: string;
	reposRefreshMs?: number;
	/** How long a socket must survive before its backoff escalation resets (default 60s). */
	supersededSettledMs?: number;
	/** How long to wait before re-asking when it serves nothing (default 15s). */
	emptyListRetryMs?: number;
	workspaceRoot: string;
	logger: Logger;
	signal: AbortSignal;
	fetch?: typeof fetch;
	connectWebSocket?: (url: string, headers: Record<string, string>) => RunnerSocket;
	sleep?: SleepFn;
	pingIntervalMs?: number;
	pongTimeoutMs?: number;
	remoteUrlForRepo?: (repo: string) => string;
	/** Optional pre-opened brief runtime (used in tests or custom wiring). */
	briefRuntime?: RunnerBriefExecutorHandle;
}

/**
 * The repositories to serve. The Worker owns the list (a runner cannot serve a
 * repository it cannot name, and it must not decide what PiG works on), so a
 * session either holds a fixed set or re-reads the Worker's answer while it runs.
 * One of the two is required: a runner with neither would start and serve nothing.
 */
export type RunnerSessionOptions = RunnerSessionBase &
	(
		| { repos: string[]; listRepos?: undefined }
		| {
				listRepos: () => Promise<{ repos: string[]; complete?: boolean }>;
				repos?: undefined;
		  }
	);

const DEFAULT_REPOS_REFRESH_MS = 60_000;
/** Retrying the repository list is cheap and a runner serving nothing is useless. */
const EMPTY_LIST_RETRY_MS = 15_000;

/**
 * Outbound transport: the runner keeps one Hibernating WebSocket open per
 * repository so idle Durable Objects hibernate at zero duration cost, executes
 * pushed calls locally, and reports results over `POST /api/runner/complete`.
 */
export async function runRunnerSession(options: RunnerSessionOptions): Promise<void> {
	const baseUrl = options.pigUrl.replace(/\/+$/, "");
	const authHeader = `Bearer ${options.token}`;
	const briefOwner = new BriefRuntimeOwner({
		workspaceRoot: options.workspaceRoot,
		pigUrl: baseUrl,
		token: options.token,
		logger: options.logger,
		...(options.remoteUrlForRepo ? { remoteUrlForRepo: options.remoteUrlForRepo } : {}),
		...(options.briefRuntime ? { briefRuntime: options.briefRuntime } : {}),
	});
	const handleCall = createCallHandler({
		baseUrl,
		token: options.token,
		logger: options.logger,
		signal: options.signal,
		fetchImpl: options.fetch ?? fetch,
		getBriefRuntime: () => briefOwner.get(),
	});
	const pool = new RepoSocketPool({
		logger: options.logger,
		runRepo: (repo, signal) =>
			runRepoSocket({
				repo,
				baseUrl,
				authHeader,
				signal,
				logger: options.logger,
				handleCall,
				...(options.connectWebSocket ? { connectWebSocket: options.connectWebSocket } : {}),
				...(options.sleep ? { sleep: options.sleep } : {}),
				...(options.pingIntervalMs !== undefined ? { pingIntervalMs: options.pingIntervalMs } : {}),
				...(options.pongTimeoutMs !== undefined ? { pongTimeoutMs: options.pongTimeoutMs } : {}),
				...(options.supersededSettledMs !== undefined
					? { supersededSettledMs: options.supersededSettledMs }
					: {}),
			}),
	});

	options.logger.info("Runner session started", { pigUrl: baseUrl, transport: "outbound-ws" });

	const onSessionAbort = () => {
		pool.abortAll();
		void briefOwner.close();
	};
	options.signal.addEventListener("abort", onSessionAbort, { once: true });

	try {
		if (!options.listRepos) {
			for (const repo of options.repos) pool.attach(repo);
			await pool.settle();
		} else {
			await runDynamicRepoLoop({
				listRepos: options.listRepos,
				pool,
				signal: options.signal,
				logger: options.logger,
				refreshIntervalMs: options.reposRefreshMs ?? DEFAULT_REPOS_REFRESH_MS,
				emptyListRetryMs: options.emptyListRetryMs ?? EMPTY_LIST_RETRY_MS,
				...(options.sleep ? { sleep: options.sleep } : {}),
			});
		}
	} finally {
		options.signal.removeEventListener("abort", onSessionAbort);
		await briefOwner.close();
	}
}
