import type { RunnerBriefRequest } from "../durable/runner-brief.ts";
import type { Logger } from "../logger.ts";
import {
	RunnerBriefRuntime,
	type RunnerBriefExecutorHandle,
} from "./brief-runtime.ts";
import { RunnerError } from "./errors.ts";

export interface RunnerSocket {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(
		type: "close",
		listener: (event: { code?: number; reason?: string }) => void,
	): void;
	addEventListener(type: "error", listener: (event: unknown) => void): void;
}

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
	sleep?: (ms: number) => Promise<void>;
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

interface RunnerCall {
	id: string;
	repo: string;
	operation: string;
	args: Record<string, unknown>;
}

const WS_OPEN = 1;
const MAX_BACKOFF_MS = 30_000;
const COMPLETE_RETRY_MS = 120_000;
const DEFAULT_PING_INTERVAL_MS = 55_000;
const DEFAULT_PONG_TIMEOUT_MS = 15_000;
const SUPERSEDED_BACKOFF_MS = 15_000;
const SUPERSEDED_MAX_BACKOFF_MS = 300_000;
const SUPERSEDED_SETTLED_MS = 60_000;
const DEFAULT_REPOS_REFRESH_MS = 60_000;
/** Retrying the repository list is cheap and a runner serving nothing is useless. */
const EMPTY_LIST_RETRY_MS = 15_000;

/**
 * Reports a finished call. The operation already ran, so retrying the operation
 * is never an option; only the report is retried, for as long as PiG is still
 * willing to accept it.
 */
export async function reportCompletion(
	post: () => Promise<unknown>,
	retryForMs = COMPLETE_RETRY_MS,
): Promise<boolean> {
	const deadline = Date.now() + retryForMs;
	for (let delay = 250; ; delay = Math.min(2_000, delay * 2)) {
		try {
			await post();
			return true;
		} catch {
			if (Date.now() + delay >= deadline) return false;
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
}

export function runnerWebSocketUrl(pigUrl: string, repo: string): string {
	const url = new URL(pigUrl.endsWith("/") ? pigUrl : `${pigUrl}/`);
	if (url.protocol === "https:") url.protocol = "wss:";
	else if (url.protocol === "http:") url.protocol = "ws:";
	else throw new Error(`Unsupported PiG URL protocol for WebSocket: ${url.protocol}`);
	const target = new URL("api/runner/connect", url);
	target.searchParams.set("repo", repo);
	return target.toString();
}

function defaultConnectWebSocket(url: string, headers: Record<string, string>): RunnerSocket {
	return new WebSocket(url, { headers }) as unknown as RunnerSocket;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}

function describe(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "object" && error !== null && "message" in error) {
		return String((error as { message: unknown }).message);
	}
	return String(error);
}

function decodeMessage(data: unknown): string | null {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
	if (ArrayBuffer.isView(data)) {
		return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
	}
	return null;
}

function parseCallEnvelope(text: string, repo: string): RunnerCall | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const envelope = parsed as Record<string, unknown>;
	if (envelope.type !== "call") return null;
	const raw = envelope.call;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	const id = typeof record.id === "string" ? record.id : "";
	const operation = typeof record.operation === "string" ? record.operation : "";
	if (id === "" || operation === "") return null;
	return {
		id,
		repo,
		operation,
		args:
			typeof record.args === "object" && record.args !== null && !Array.isArray(record.args)
				? (record.args as Record<string, unknown>)
				: {},
	};
}

async function executeCall(
	call: RunnerCall,
	getBriefRuntime: () => Promise<RunnerBriefExecutorHandle>,
): Promise<unknown> {
	if (call.operation === "run-brief") {
		const runtime = await getBriefRuntime();
		return runtime.runBrief(call.args as unknown as RunnerBriefRequest);
	}
	if (call.operation === "cancel-brief") {
		const runtime = await getBriefRuntime();
		const briefId = typeof call.args.briefId === "string" ? call.args.briefId : "";
		if (!briefId) throw new RunnerError(400, "briefId is required");
		return runtime.cancelBrief(briefId);
	}
	throw new RunnerError(400, `Unsupported runner operation: ${call.operation}`);
}

/**
 * Outbound transport: the runner keeps one Hibernating WebSocket open per
 * repository so idle Durable Objects hibernate at zero duration cost, executes
 * pushed calls locally, and reports results over `POST /api/runner/complete`.
 */
export async function runRunnerSession(options: RunnerSessionOptions): Promise<void> {
	const fetchImpl = options.fetch ?? fetch;
	const connectWebSocket = options.connectWebSocket ?? defaultConnectWebSocket;
	const sleep = options.sleep ?? ((ms: number) => sleepAbortable(ms, options.signal));
	const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
	const pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
	const baseUrl = options.pigUrl.replace(/\/+$/, "");
	const ownedBriefState: { runtime: RunnerBriefExecutorHandle | null } = { runtime: null };
	let openingBriefRuntime: Promise<RunnerBriefExecutorHandle> | null = null;
	const getBriefRuntime = async (): Promise<RunnerBriefExecutorHandle> => {
		if (options.briefRuntime) return options.briefRuntime;
		if (ownedBriefState.runtime) return ownedBriefState.runtime;
		if (!openingBriefRuntime) {
			openingBriefRuntime = RunnerBriefRuntime.open({
				workspaceRoot: options.workspaceRoot,
				pigUrl: baseUrl,
				token: options.token,
				logger: options.logger,
				...(options.remoteUrlForRepo ? { remoteUrlForRepo: options.remoteUrlForRepo } : {}),
			})
				.then((runtime) => {
					ownedBriefState.runtime = runtime;
					return runtime;
				})
				.catch((error) => {
					openingBriefRuntime = null;
					throw error;
				});
		}
		return openingBriefRuntime;
	};
	const authHeader = `Bearer ${options.token}`;
	const postHeaders = {
		authorization: authHeader,
		"content-type": "application/json",
	};

	options.logger.info("Runner session started", {
		pigUrl: baseUrl,
		transport: "outbound-ws",
	});

	async function handleCall(call: RunnerCall): Promise<void> {
		let result: unknown = null;
		let error: string | null = null;
		try {
			result = await executeCall(call, getBriefRuntime);
		} catch (caught) {
			error = describe(caught);
			options.logger.warn("Runner operation failed", {
				repo: call.repo,
				operation: call.operation,
				error,
			});
		}
		const reported = await reportCompletion(async () => {
			const completeUrl = `${baseUrl}/api/runner/complete?repo=${encodeURIComponent(call.repo)}`;
			const response = await fetchImpl(completeUrl, {
				method: "POST",
				headers: postHeaders,
				body: JSON.stringify({ repo: call.repo, callId: call.id, result, error }),
				signal: options.signal,
			});
			if (!response.ok) throw new Error(`complete failed: ${response.status}`);
		});
		if (!reported) {
			// The work is done but PiG never learned the outcome. Re-running it
			// would repeat a commit or a push, so stop and let the attempt time out.
			options.logger.error("Could not report a finished runner call", {
				repo: call.repo,
				callId: call.id,
				operation: call.operation,
			});
		}
	}

	async function runRepoSocket(repo: string, signal: AbortSignal): Promise<void> {
		const wsUrl = runnerWebSocketUrl(baseUrl, repo);
		let backoff = 1_000;
		let supersededBackoff = SUPERSEDED_BACKOFF_MS;
		let openedAt = 0;
		let execChain: Promise<void> = Promise.resolve();
		const concurrentTasks = new Set<Promise<void>>();

		while (!signal.aborted) {
			let opened = false;
			let closeReason = "";
			let delay = 0;
			let lastError: string | null = null;

			try {
				await new Promise<void>((resolve) => {
					const socket = connectWebSocket(wsUrl, { authorization: authHeader });
					let settled = false;
					let pingTimer: ReturnType<typeof setInterval> | null = null;
					let pongTimer: ReturnType<typeof setTimeout> | null = null;

					const clearTimers = () => {
						if (pingTimer !== null) {
							clearInterval(pingTimer);
							pingTimer = null;
						}
						if (pongTimer !== null) {
							clearTimeout(pongTimer);
							pongTimer = null;
						}
					};

					const finish = () => {
						if (settled) return;
						settled = true;
						clearTimers();
						signal.removeEventListener("abort", onAbort);
						resolve();
					};

					const onAbort = () => {
						try {
							socket.close(1000, "shutdown");
						} catch {
							// ignore
						}
						finish();
					};

					signal.addEventListener("abort", onAbort, { once: true });

					socket.addEventListener("open", () => {
						opened = true;
						openedAt = Date.now();
						backoff = 1_000;
						options.logger.info("Runner WebSocket connected", { repo });
						if (pingIntervalMs > 0) {
							pingTimer = setInterval(() => {
								if (socket.readyState !== WS_OPEN) return;
								try {
									socket.send("ping");
								} catch {
									return;
								}
								if (pongTimer === null && pongTimeoutMs > 0) {
									pongTimer = setTimeout(() => {
										pongTimer = null;
										lastError = "pong timeout";
										try {
											socket.close(4000, "pong timeout");
										} catch {
											// ignore
										}
										finish();
									}, pongTimeoutMs);
								}
							}, pingIntervalMs);
						}
					});

					socket.addEventListener("message", (event) => {
						const text = decodeMessage(event.data);
						if (text === null) return;
						if (text === "pong") {
							if (pongTimer !== null) {
								clearTimeout(pongTimer);
								pongTimer = null;
							}
							return;
						}
						const call = parseCallEnvelope(text, repo);
						if (!call) return;
						if (call.operation === "run-brief" || call.operation === "cancel-brief") {
							const task = handleCall(call)
								.catch((caught) => {
									options.logger.error("Unexpected runner brief handler error", {
										repo,
										callId: call.id,
										error: describe(caught),
									});
								})
								.finally(() => {
									concurrentTasks.delete(task);
								});
							concurrentTasks.add(task);
							return;
						}
						execChain = execChain
							.then(() => handleCall(call))
							.catch((caught) => {
								options.logger.error("Unexpected runner call handler error", {
									repo,
									callId: call.id,
									error: describe(caught),
								});
							});
					});

					socket.addEventListener("error", (event) => {
						lastError = describe(event);
					});

					socket.addEventListener("close", (event) => {
						closeReason = typeof event.reason === "string" ? event.reason : "";
						finish();
					});
				});
			} catch (caught) {
				lastError = describe(caught);
			}

			if (signal.aborted) break;

			// A socket that survived its settling window was not a takeover loop, so the
			// next supersede starts from the floor again.
			if (opened && Date.now() - openedAt >= supersededSettledMs) {
				supersededBackoff = SUPERSEDED_BACKOFF_MS;
			}
			if (closeReason === "superseded") {
				// Another runner holds this repository. Contesting it on a short backoff
				// would make both runners steal it forever and keep the Durable Object
				// awake, so back off far past the normal reconnect window instead. The
				// escalation is applied after this wait, so the first one is the floor.
				delay = supersededBackoff;
				supersededBackoff = Math.min(SUPERSEDED_MAX_BACKOFF_MS, supersededBackoff * 2);
			} else {
				delay = backoff;
			}
			options.logger.warn("Runner WebSocket disconnected; reconnecting", {
				repo,
				opened,
				reason: closeReason || lastError || "closed",
				retryInMs: delay,
			});
			await sleep(delay);
			backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
		}

		await execChain;
		await Promise.allSettled([...concurrentTasks]);
	}

	let closingOwnedRuntime: Promise<void> | null = null;
	const closeOwnedBriefRuntime = (): Promise<void> => {
		if (closingOwnedRuntime) return closingOwnedRuntime;
		const runtime = ownedBriefState.runtime;
		ownedBriefState.runtime = null;
		openingBriefRuntime = null;
		if (!runtime) return Promise.resolve();
		closingOwnedRuntime = runtime.close().catch(() => undefined);
		return closingOwnedRuntime;
	};
	const onSessionAbort = () => {
		void closeOwnedBriefRuntime();
	};
	options.signal.addEventListener("abort", onSessionAbort, { once: true });

	const attached = new Map<string, { controller: AbortController; done: Promise<void> }>();
	const settling = new Set<Promise<void>>();
	const attach = (repo: string): void => {
		if (attached.has(repo)) return;
		const controller = new AbortController();
		const entry: { controller: AbortController; done: Promise<void> } = {
			controller,
			done: Promise.resolve(),
		};
		// A repository can leave the served list and come back while its previous
		// socket is still settling an in-flight brief, so the owner of an entry is
		// the only one allowed to retire it: unlinking by name would drop the entry
		// that replaced it and leave that socket untracked and unclosable.
		entry.done = runRepoSocket(repo, controller.signal)
			.catch((error) => {
				// Nothing awaits `done` until a detach or the session end, and an
				// unhandled rejection would take the process down instead of naming the
				// repository that cannot be served.
				options.logger.error("Runner stopped serving a repository", {
					repo,
					error: describe(error),
				});
			})
			.finally(() => {
				if (attached.get(repo) === entry) attached.delete(repo);
			});
		attached.set(repo, entry);
	};
	// A per-repository socket loop stops when its own controller aborts, so the
	// session has to abort them all when it ends.
	options.signal.addEventListener(
		"abort",
		() => {
			for (const entry of attached.values()) entry.controller.abort();
		},
		{ once: true },
	);
	const detach = (repo: string, reason: "list" | "shutdown"): void => {
		const entry = attached.get(repo);
		if (!entry) return;
		// Forget it immediately: a repository that comes back on the next read must
		// attach a fresh socket instead of waiting for the old loop to unwind.
		attached.delete(repo);
		// The loop observes this immediately unless it is sleeping between reconnect
		// attempts; that sleep follows the session signal, so a detached socket can
		// outlive the detach by one backoff. It serves nothing and cannot reconnect,
		// because the loop re-checks this signal before every attempt.
		entry.controller.abort();
		const settled = entry.done.catch(() => undefined);
		settling.add(settled);
		void settled.finally(() => settling.delete(settled));
		if (reason === "list") {
			options.logger.info("Runner stops serving a repository", { repo });
		}
	};
	const settle = async (): Promise<void> => {
		while (attached.size > 0 || settling.size > 0) {
			await Promise.allSettled([
				...[...attached.values()].map((entry) => entry.done),
				...settling,
			]);
		}
	};

	const refreshIntervalMs = options.reposRefreshMs ?? DEFAULT_REPOS_REFRESH_MS;
	const emptyListRetryMs = options.emptyListRetryMs ?? EMPTY_LIST_RETRY_MS;
	const supersededSettledMs = options.supersededSettledMs ?? SUPERSEDED_SETTLED_MS;
	try {
		if (!options.listRepos) {
			for (const repo of options.repos) attach(repo);
			await settle();
		} else {
			const listRepos = options.listRepos;
			let serving: string[] = [];
			let readOnce = false;
			while (!options.signal.aborted) {
				let wanted: string[] | null = null;
				let partial = false;
				try {
					const answer = await listRepos();
					wanted = answer.repos;
					partial = answer.complete === false;
				} catch (caught) {
					// Keep serving the last known set: a Worker hiccup must not stop a
					// runner that still owes it a result. At startup there is no last
					// known set, so the retry below is short instead of a full interval.
					if (!options.signal.aborted) {
						options.logger.warn("Could not read the served repository list", {
							error: describe(caught),
							serving: serving.length,
						});
					}
				}
				if (wanted) {
					const added = wanted.filter((repo) => !serving.includes(repo));
					// A partial answer may be short because one installation failed to
					// list, so it may only add: detaching on it would churn sockets and
					// delay work the Durable Object is still holding.
					const removed = partial ? [] : serving.filter((repo) => !wanted.includes(repo));
					if (partial) {
						options.logger.warn("Serving the repositories from a partial list", {
							repos: wanted.length,
						});
					}
					for (const repo of wanted) attach(repo);
					for (const repo of removed) detach(repo, "list");
					if (!readOnce || added.length > 0 || removed.length > 0) {
						options.logger.info("Runner serves repositories", {
							repos: wanted.length,
							added,
							removed,
						});
					}
					// A partial answer may not shrink what is served: forgetting a
					// repository now would also hide it from the next complete answer, so
					// it would never be detached.
					serving = partial
						? [...new Set([...serving, ...wanted])]
						: wanted;
					readOnce = true;
				}
				if (options.signal.aborted) break;
				await sleep(serving.length === 0 ? emptyListRetryMs : refreshIntervalMs);
			}
			for (const repo of [...attached.keys()]) detach(repo, "shutdown");
			await settle();
		}
	} finally {
		options.signal.removeEventListener("abort", onSessionAbort);
		await closeOwnedBriefRuntime();
	}
}
