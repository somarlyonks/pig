import { errorMessage } from "../error-text.ts";
import { asRecord } from "../json.ts";
import type { Logger } from "../logger.ts";
import { sleep as sleepAbortable } from "../sleep.ts";
import type { RunnerCall } from "./call-handler.ts";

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

const WS_OPEN = 1;
export const INITIAL_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 30_000;
export const DEFAULT_PING_INTERVAL_MS = 55_000;
export const DEFAULT_PONG_TIMEOUT_MS = 15_000;
export const SUPERSEDED_BACKOFF_MS = 15_000;
export const SUPERSEDED_MAX_BACKOFF_MS = 300_000;
export const SUPERSEDED_SETTLED_MS = 60_000;

export function runnerWebSocketUrl(pigUrl: string, repo: string): string {
	const url = new URL(pigUrl.endsWith("/") ? pigUrl : `${pigUrl}/`);
	if (url.protocol === "https:") url.protocol = "wss:";
	else if (url.protocol === "http:") url.protocol = "ws:";
	else throw new Error(`Unsupported PiG URL protocol for WebSocket: ${url.protocol}`);
	const target = new URL("api/runner/connect", url);
	target.searchParams.set("repo", repo);
	return target.toString();
}

export function defaultConnectWebSocket(
	url: string,
	headers: Record<string, string>,
): RunnerSocket {
	return new WebSocket(url, { headers }) as unknown as RunnerSocket;
}

export function describeError(error: unknown): string {
	if (
		!(error instanceof Error) &&
		typeof error === "object" &&
		error !== null &&
		"message" in error
	) {
		return String((error as { message: unknown }).message);
	}
	return errorMessage(error);
}

export function decodeMessage(data: unknown): string | null {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
	if (ArrayBuffer.isView(data)) {
		return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
	}
	return null;
}

export function parseCallEnvelope(text: string, repo: string): RunnerCall | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	const envelope = asRecord(parsed);
	if (envelope?.type !== "call") return null;
	const record = asRecord(envelope.call);
	if (!record) return null;
	const id = typeof record.id === "string" ? record.id : "";
	const operation = typeof record.operation === "string" ? record.operation : "";
	if (id === "" || operation === "") return null;
	return {
		id,
		repo,
		operation,
		args: asRecord(record.args) ?? {},
	};
}

export interface ConnectionOutcome {
	opened: boolean;
	openDurationMs: number;
	closeReason: string;
	lastError: string | null;
}

export class ReconnectBackoff {
	private backoffMs = INITIAL_BACKOFF_MS;
	private supersededBackoffMs = SUPERSEDED_BACKOFF_MS;
	private readonly supersededSettledMs: number;

	constructor(supersededSettledMs = SUPERSEDED_SETTLED_MS) {
		this.supersededSettledMs = supersededSettledMs;
	}

	nextDelay(outcome: Pick<ConnectionOutcome, "opened" | "openDurationMs" | "closeReason">): number {
		if (outcome.opened) {
			this.backoffMs = INITIAL_BACKOFF_MS;
			// A socket that survived its settling window was not a takeover loop, so the
			// next supersede starts from the floor again.
			if (outcome.openDurationMs >= this.supersededSettledMs) {
				this.supersededBackoffMs = SUPERSEDED_BACKOFF_MS;
			}
		}
		let delay: number;
		if (outcome.closeReason === "superseded") {
			// Another runner holds this repository. Contesting it on a short backoff
			// would make both runners steal it forever and keep the Durable Object
			// awake, so back off far past the normal reconnect window instead. The
			// escalation is applied after this wait, so the first one is the floor.
			delay = this.supersededBackoffMs;
			this.supersededBackoffMs = Math.min(
				SUPERSEDED_MAX_BACKOFF_MS,
				this.supersededBackoffMs * 2,
			);
		} else {
			delay = this.backoffMs;
		}
		this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
		return delay;
	}
}

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export function sleepWithSignal(
	ms: number,
	signal: AbortSignal,
	customSleep?: SleepFn,
): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	if (!customSleep) return sleepAbortable(ms, signal);
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => resolve();
		signal.addEventListener("abort", onAbort, { once: true });
		customSleep(ms, signal).then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

export interface SocketConnectionOptions {
	repo: string;
	wsUrl: string;
	authHeader: string;
	signal: AbortSignal;
	logger: Logger;
	connectWebSocket: (url: string, headers: Record<string, string>) => RunnerSocket;
	pingIntervalMs: number;
	pongTimeoutMs: number;
	handleCall: (call: RunnerCall) => Promise<void>;
	concurrentTasks: Set<Promise<void>>;
}

function startHeartbeat(
	socket: RunnerSocket,
	pingIntervalMs: number,
	pongTimeoutMs: number,
	onPongTimeout: () => void,
): { onPong: () => void; clear: () => void } {
	let pingTimer: ReturnType<typeof setInterval> | null = null;
	let pongTimer: ReturnType<typeof setTimeout> | null = null;

	const clearPong = () => {
		if (pongTimer !== null) {
			clearTimeout(pongTimer);
			pongTimer = null;
		}
	};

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
					onPongTimeout();
				}, pongTimeoutMs);
			}
		}, pingIntervalMs);
	}

	return {
		onPong: clearPong,
		clear: () => {
			if (pingTimer !== null) {
				clearInterval(pingTimer);
				pingTimer = null;
			}
			clearPong();
		},
	};
}

export function runSocketConnection(options: SocketConnectionOptions): Promise<ConnectionOutcome> {
	if (options.signal.aborted) {
		return Promise.resolve({ opened: false, openDurationMs: 0, closeReason: "", lastError: null });
	}
	return new Promise<ConnectionOutcome>((resolve) => {
		const socket = options.connectWebSocket(options.wsUrl, { authorization: options.authHeader });
		let opened = false;
		let openedAt = 0;
		let closeReason = "";
		let lastError: string | null = null;
		let settled = false;
		let heartbeat: { onPong: () => void; clear: () => void } | null = null;

		const finish = () => {
			if (settled) return;
			settled = true;
			heartbeat?.clear();
			heartbeat = null;
			options.signal.removeEventListener("abort", onAbort);
			resolve({
				opened,
				openDurationMs: opened ? Date.now() - openedAt : 0,
				closeReason,
				lastError,
			});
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
			openedAt = Date.now();
			options.logger.info("Runner WebSocket connected", { repo: options.repo });
			heartbeat = startHeartbeat(socket, options.pingIntervalMs, options.pongTimeoutMs, () => {
				lastError = "pong timeout";
				try {
					socket.close(4000, "pong timeout");
				} catch {
					// ignore
				}
				finish();
			});
		});

		socket.addEventListener("message", (event) => {
			const text = decodeMessage(event.data);
			if (text === null) return;
			if (text === "pong") {
				heartbeat?.onPong();
				return;
			}
			const call = parseCallEnvelope(text, options.repo);
			if (!call) return;
			const task = options
				.handleCall(call)
				.catch((caught) => {
					options.logger.error("Unexpected runner call handler error", {
						repo: options.repo,
						callId: call.id,
						error: describeError(caught),
					});
				})
				.finally(() => {
					options.concurrentTasks.delete(task);
				});
			options.concurrentTasks.add(task);
		});

		socket.addEventListener("error", (event) => {
			lastError = describeError(event);
		});

		socket.addEventListener("close", (event) => {
			closeReason = typeof event.reason === "string" ? event.reason : "";
			finish();
		});
	});
}

export interface RepoSocketOptions {
	repo: string;
	baseUrl: string;
	authHeader: string;
	signal: AbortSignal;
	logger: Logger;
	connectWebSocket?: (url: string, headers: Record<string, string>) => RunnerSocket;
	sleep?: SleepFn;
	pingIntervalMs?: number;
	pongTimeoutMs?: number;
	supersededSettledMs?: number;
	handleCall: (call: RunnerCall) => Promise<void>;
}

export async function runRepoSocket(options: RepoSocketOptions): Promise<void> {
	const wsUrl = runnerWebSocketUrl(options.baseUrl, options.repo);
	const connectWebSocket = options.connectWebSocket ?? defaultConnectWebSocket;
	const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
	const pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
	const backoff = new ReconnectBackoff(options.supersededSettledMs ?? SUPERSEDED_SETTLED_MS);
	const concurrentTasks = new Set<Promise<void>>();

	while (!options.signal.aborted) {
		let outcome: ConnectionOutcome;
		try {
			outcome = await runSocketConnection({
				repo: options.repo,
				wsUrl,
				authHeader: options.authHeader,
				signal: options.signal,
				logger: options.logger,
				connectWebSocket,
				pingIntervalMs,
				pongTimeoutMs,
				handleCall: options.handleCall,
				concurrentTasks,
			});
		} catch (caught) {
			outcome = {
				opened: false,
				openDurationMs: 0,
				closeReason: "",
				lastError: describeError(caught),
			};
		}

		if (options.signal.aborted) break;

		const delay = backoff.nextDelay(outcome);
		options.logger.warn("Runner WebSocket disconnected; reconnecting", {
			repo: options.repo,
			opened: outcome.opened,
			reason: outcome.closeReason || outcome.lastError || "closed",
			retryInMs: delay,
		});
		await sleepWithSignal(delay, options.signal, options.sleep);
	}

	await Promise.allSettled([...concurrentTasks]);
}
