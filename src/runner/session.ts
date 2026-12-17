import type { RunnerBriefRequest } from "../durable/runner-brief.ts";
import type { Logger } from "../logger.ts";
import {
	RunnerBriefRuntime,
	type RunnerBriefExecutorHandle,
} from "./brief-runtime.ts";
import {
	RunnerError,
	createWorkspace,
	executeOperation,
	type RunnerConfig,
} from "./operations.ts";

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

export interface RunnerSessionOptions {
	pigUrl: string;
	token: string;
	repos: string[];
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

interface RunnerCall {
	id: string;
	repo: string;
	operation: string;
	workspaceId?: string;
	args: Record<string, unknown>;
}

const WS_OPEN = 1;
const MAX_BACKOFF_MS = 30_000;
const COMPLETE_RETRY_MS = 120_000;
const DEFAULT_PING_INTERVAL_MS = 55_000;
const DEFAULT_PONG_TIMEOUT_MS = 15_000;
const SUPERSEDED_BACKOFF_MS = 5_000;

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
		...(typeof record.workspaceId === "string" ? { workspaceId: record.workspaceId } : {}),
	};
}

async function executeCall(
	config: RunnerConfig,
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
	if (call.operation === "create-workspace") {
		return createWorkspace(config, call.args);
	}
	if (!call.workspaceId) {
		throw new RunnerError(400, `Operation ${call.operation} needs a workspace`);
	}
	return executeOperation(config, call.workspaceId, call.operation, call.args);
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
	const config: RunnerConfig = {
		workspaceRoot: options.workspaceRoot,
		...(options.remoteUrlForRepo ? { remoteUrlForRepo: options.remoteUrlForRepo } : {}),
	};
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
		repos: options.repos.length,
		transport: "outbound-ws",
	});

	async function handleCall(call: RunnerCall): Promise<void> {
		let result: unknown = null;
		let error: string | null = null;
		try {
			result = await executeCall(config, call, getBriefRuntime);
		} catch (caught) {
			error = describe(caught);
			options.logger.warn("Runner operation failed", {
				repo: call.repo,
				operation: call.operation,
				workspaceId: call.workspaceId,
				error,
			});
		}
		const reported = await reportCompletion(async () => {
			const response = await fetchImpl(`${baseUrl}/api/runner/complete`, {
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

	async function runRepoSocket(repo: string): Promise<void> {
		const wsUrl = runnerWebSocketUrl(baseUrl, repo);
		let backoff = 1_000;
		let execChain: Promise<void> = Promise.resolve();
		const concurrentTasks = new Set<Promise<void>>();

		while (!options.signal.aborted) {
			let opened = false;
			let closeReason = "";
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
						options.signal.removeEventListener("abort", onAbort);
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

					options.signal.addEventListener("abort", onAbort, { once: true });

					socket.addEventListener("open", () => {
						opened = true;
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

			if (options.signal.aborted) break;

			const delay =
				closeReason === "superseded" ? Math.max(backoff, SUPERSEDED_BACKOFF_MS) : backoff;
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

	try {
		await Promise.all(options.repos.map((repo) => runRepoSocket(repo)));
	} finally {
		options.signal.removeEventListener("abort", onSessionAbort);
		await closeOwnedBriefRuntime();
	}
}
