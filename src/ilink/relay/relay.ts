import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger } from "../../logger.ts";
import {
	MAX_INBOUND_MEDIA_ITEMS,
	normalizeInbound,
	type IlinkInboundMessage,
	type IlinkMediaRef,
} from "../messages.ts";
import { IlinkApiError, IlinkClient, type IlinkCredentials } from "../protocol.ts";
import { isAllowedPeer, type IlinkCredentialsInput, type IlinkRelayState } from "../runtime.ts";
import type { IlinkOutboxItem } from "../sender.ts";
import { ILINK_SIGNATURE_HEADER, ILINK_TIMESTAMP_HEADER, verifyIlinkRequest } from "../signing.ts";
import {
	detectMediaFormat,
	downloadAndDecryptMedia,
	extractRawMedia,
	randomMediaKey,
} from "./media-crypto.ts";
import { WorkerClientError, type IlinkWorkerClient } from "./worker-client.ts";
import { errorMessage } from "../../error-text.ts";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 4_000;
const TYPING_TICKET_TTL_MS = 10 * 60_000;
const MIN_LONG_POLL_MS = 5_000;
const MAX_LONG_POLL_MS = 120_000;
const DEFAULT_MAX_IDLE_REFRESH_MS = 10 * 60_000;
const DEFAULT_MIN_EMPTY_POLL_MS = 1_000;
const DEFAULT_MEDIA_CONCURRENCY = 4;

export interface RelayOptions {
	/** Set to `null` in zero-port outbound mode to skip opening an HTTP listener. */
	port: number | null;
	host?: string;
	secret: string;
	worker: IlinkWorkerClient;
	logger: Logger;
	/** Used for iLink and CDN calls; defaults to global fetch. */
	fetch?: typeof fetch;
	cdnBaseUrl?: string;
	channelVersion?: string;
	now?: () => number;
	/** Initial refresh interval when an account has no active credentials. */
	idleRefreshMs?: number;
	/** Maximum backoff interval when an account stays unconfigured or expired. */
	maxIdleRefreshMs?: number;
	/** Optional periodic state refresh while active; defaults to null (event-driven so idle DOs hibernate). */
	stateRefreshMs?: number | null;
	/** Wait duration for on-demand outbound outbox long polls while turns are active. */
	outboxWaitMs?: number;
	/** Minimum delay between consecutive empty `getupdates` polls to prevent tight upstream spins. */
	minEmptyPollMs?: number;
	maxBackoffMs?: number;
	/** Maximum concurrent inbound media downloads and uploads per poll batch; defaults to 4. */
	mediaConcurrency?: number;
}

export interface RelayStatus {
	status: IlinkRelayState["status"] | "starting";
	transport: "inbound" | "outbound" | "unknown";
	polls: number;
	batches: number;
	outboxDelivered: number;
	lastError: string | null;
}

export interface RunningRelay {
	port: number | null;
	status(): RelayStatus;
	refreshState(): Promise<void>;
	close(): Promise<void>;
}

class RelayHttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	response.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(text),
	});
	response.end(text);
}

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > MAX_BODY_BYTES) throw new RelayHttpError(413, "request body too large");
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function parseObject(text: string): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(text);
		if (typeof value === "object" && value !== null && !Array.isArray(value)) {
			return value as Record<string, unknown>;
		}
	} catch {
		// fall through
	}
	throw new RelayHttpError(400, "JSON object required");
}

function requiredString(body: Record<string, unknown>, key: string, max: number): string {
	const value = body[key];
	if (typeof value !== "string" || value === "" || value.length > max) {
		throw new RelayHttpError(400, `${key} is required`);
	}
	return value;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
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

function clampLongPollMs(value: number): number {
	if (!Number.isFinite(value)) return 35_000;
	return Math.min(MAX_LONG_POLL_MS, Math.max(MIN_LONG_POLL_MS, value));
}

async function runWithConcurrency<T>(
	items: readonly T[],
	limit: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	if (items.length === 0) return;
	let nextIndex = 0;
	const concurrency = Math.min(Math.max(1, limit), items.length);
	await Promise.all(
		Array.from({ length: concurrency }, async () => {
			while (nextIndex < items.length) {
				const currentIndex = nextIndex;
				nextIndex += 1;
				const item = items[currentIndex];
				if (item !== undefined) {
					await worker(item);
				}
			}
		}),
	);
}

/**
 * The stateless iLink relay: holds the single `getupdates` long poll, turns
 * each batch into a signed push to the durable host, optionally decrypts
 * inbound media to R2, and delivers outbound messages either via inbound HTTP
 * callbacks or zero-port outbound outbox polling.
 */
export async function startRelay(options: RelayOptions): Promise<RunningRelay> {
	const { logger, worker } = options;
	const now = options.now ?? (() => Date.now());
	const idleRefreshMs = options.idleRefreshMs ?? 30_000;
	const maxIdleRefreshMs =
		options.maxIdleRefreshMs ??
		(options.idleRefreshMs !== undefined
			? options.idleRefreshMs
			: Math.max(idleRefreshMs, DEFAULT_MAX_IDLE_REFRESH_MS));
	const stateRefreshMs =
		options.stateRefreshMs !== undefined && options.stateRefreshMs !== null && options.stateRefreshMs > 0
			? options.stateRefreshMs
			: null;
	const outboxWaitMs = options.outboxWaitMs ?? 20_000;
	const minEmptyPollMs = options.minEmptyPollMs ?? DEFAULT_MIN_EMPTY_POLL_MS;
	const maxBackoffMs = options.maxBackoffMs ?? 30_000;
	const mediaConcurrency = Math.max(
		1,
		Math.floor(
			options.mediaConcurrency !== undefined && Number.isFinite(options.mediaConcurrency)
				? options.mediaConcurrency
				: DEFAULT_MEDIA_CONCURRENCY,
		),
	);
	const stop = new AbortController();
	const typingTickets = new Map<string, { ticket: string; at: number }>();
	const latestContextTokens = new Map<string, string>();
	let announcedToken: string | null = null;
	const status: RelayStatus = {
		status: "starting",
		transport: "unknown",
		polls: 0,
		batches: 0,
		outboxDelivered: 0,
		lastError: null,
	};
	let state: IlinkRelayState | null = null;
	let persistedCursor = "";
	let pollCursor = "";
	let lastRefreshAt = 0;
	let longPollMs = 35_000;
	let idleDelayMs = idleRefreshMs;
	let inFlightRefresh: Promise<IlinkRelayState> | null = null;
	let outboxActiveTurns = 0;
	let outboxNextWakeAt: number | null = null;
	let outboxWorkEpoch = 0;
	let outboxSignalVersion = 0;
	const outboxWaiters = new Set<() => void>();

	function wakeOutbox(): void {
		outboxSignalVersion += 1;
		for (const wake of [...outboxWaiters]) wake();
		outboxWaiters.clear();
	}

	function syncOutboxActivity(
		activeTurns: number | undefined,
		nextWakeAt: number | null | undefined,
		fallbackActive = 0,
		options?: { bumpEpoch?: boolean; expectedEpoch?: number },
	): void {
		const nextActive = typeof activeTurns === "number" ? activeTurns : fallbackActive;
		const nextWake = typeof nextWakeAt === "number" ? nextWakeAt : null;
		if (options?.bumpEpoch && nextActive > 0) {
			outboxWorkEpoch += 1;
		}
		// Never let an older outbox poll/ack overwrite fresher work admitted concurrently.
		if (
			options?.expectedEpoch !== undefined &&
			options.expectedEpoch !== outboxWorkEpoch &&
			(nextActive <= 0 || nextWake !== null)
		) {
			return;
		}
		const changed = nextActive !== outboxActiveTurns || nextWake !== outboxNextWakeAt;
		outboxActiveTurns = nextActive;
		outboxNextWakeAt = nextWake;
		if (changed || nextActive > 0) wakeOutbox();
	}

	function waitForOutboxSignal(timeoutMs: number | null): Promise<void> {
		const version = outboxSignalVersion;
		return new Promise((resolve) => {
			if (stop.signal.aborted || outboxSignalVersion !== version) {
				resolve();
				return;
			}
			let timer: ReturnType<typeof setTimeout> | null = null;
			const done = () => {
				if (timer !== null) clearTimeout(timer);
				outboxWaiters.delete(done);
				stop.signal.removeEventListener("abort", done);
				resolve();
			};
			if (timeoutMs !== null) {
				timer = setTimeout(done, Math.max(0, timeoutMs));
			}
			outboxWaiters.add(done);
			stop.signal.addEventListener("abort", done, { once: true });
		});
	}

	function clientFor(credentials: IlinkCredentials): IlinkClient {
		return IlinkClient.withCredentials(credentials, {
			...(options.fetch ? { fetch: options.fetch } : {}),
			...(options.channelVersion ? { channelVersion: options.channelVersion } : {}),
		});
	}

	async function refreshState(): Promise<IlinkRelayState> {
		if (inFlightRefresh) return inFlightRefresh;
		inFlightRefresh = (async () => {
			const next = await worker.state();
			const tokenChanged = state?.credentials?.botToken !== next.credentials?.botToken;
			if (tokenChanged) {
				typingTickets.clear();
				latestContextTokens.clear();
				announcedToken = null;
				if (next.credentials) {
					logger.info("Using iLink credentials from the durable host", {
						botId: next.credentials.botId,
						transport: next.transport,
						mediaEnabled: next.mediaEnabled,
					});
				}
			}
			if (state === null || tokenChanged || next.cursor !== persistedCursor) {
				persistedCursor = next.cursor;
				pollCursor = next.cursor;
			}
			state = next;
			status.status = next.status;
			status.transport = next.transport;
			lastRefreshAt = now();
			syncOutboxActivity(next.activeTurns, next.nextWakeAt, 0, { bumpEpoch: true });
			return next;
		})().finally(() => {
			inFlightRefresh = null;
		});
		return inFlightRefresh;
	}

	async function markExpired(reason: string): Promise<void> {
		if (state) state = { ...state, status: "expired" };
		status.status = "expired";
		idleDelayMs = idleRefreshMs;
		syncOutboxActivity(0, null);
		logger.warn("iLink session expired; run the login command again", { reason });
		try {
			await worker.postStatus("expired", reason.slice(0, 500));
		} catch (error) {
			logger.warn("Could not report the expired session", { error: errorMessage(error) });
		}
	}

	function activeCredentials(): IlinkCredentialsInput | null {
		return state?.status === "active" && state.credentials ? state.credentials : null;
	}

	async function bridgeInboundMedia(
		entries: ReadonlyArray<{
			raw: Parameters<typeof extractRawMedia>[0];
			message: IlinkInboundMessage;
		}>,
	): Promise<void> {
		const tasks: Array<{
			messageId: string;
			descriptor: ReturnType<typeof extractRawMedia>[number];
			attachmentIndex: number;
			slots: Array<IlinkMediaRef | null>;
		}> = [];
		const perMessageSlots: Array<{
			message: IlinkInboundMessage;
			slots: Array<IlinkMediaRef | null>;
		}> = [];

		for (const { raw, message } of entries) {
			const descriptors = extractRawMedia(raw).slice(0, MAX_INBOUND_MEDIA_ITEMS);
			if (descriptors.length === 0) continue;
			const slots: Array<IlinkMediaRef | null> = Array.from(
				{ length: descriptors.length },
				() => null,
			);
			perMessageSlots.push({ message, slots });
			for (let attachmentIndex = 0; attachmentIndex < descriptors.length; attachmentIndex += 1) {
				const descriptor = descriptors[attachmentIndex];
				if (!descriptor) continue;
				tasks.push({
					messageId: message.messageId,
					descriptor,
					attachmentIndex,
					slots,
				});
			}
		}

		await runWithConcurrency(tasks, mediaConcurrency, async (task) => {
			if (stop.signal.aborted) return;
			try {
				const plaintext = await downloadAndDecryptMedia(task.descriptor, {
					...(options.cdnBaseUrl ? { cdnBaseUrl: options.cdnBaseUrl } : {}),
					...(options.fetch ? { fetch: options.fetch } : {}),
					signal: stop.signal,
				});
				const format = detectMediaFormat(
					plaintext,
					task.descriptor.kind,
					task.descriptor.fileName,
				);
				const uploaded = await worker.putMedia(
					randomMediaKey(task.attachmentIndex, format.ext),
					plaintext,
					format.contentType,
				);
				task.slots[task.attachmentIndex] = {
					key: uploaded.key,
					kind: task.descriptor.kind,
					fileName: task.descriptor.fileName,
					contentType: format.contentType,
					size: uploaded.size,
				};
			} catch (error) {
				if (stop.signal.aborted) return;
				logger.warn("Could not bridge inbound iLink media; keeping text placeholder", {
					messageId: task.messageId,
					kind: task.descriptor.kind,
					error: errorMessage(error),
				});
			}
		});

		for (const { message, slots } of perMessageSlots) {
			const media = slots.filter((ref): ref is IlinkMediaRef => ref !== null);
			if (media.length > 0) message.media = media;
		}
	}

	async function pollOnce(credentials: IlinkCredentialsInput, current: IlinkRelayState): Promise<void> {
		const startedAt = now();
		const updates = await clientFor(credentials).getUpdates(
			pollCursor,
			stop.signal,
			longPollMs,
		);
		longPollMs = clampLongPollMs(updates.longPollMs);
		status.polls += 1;
		const normalizedEntries: Array<{
			raw: Parameters<typeof extractRawMedia>[0];
			message: IlinkInboundMessage;
		}> = [];
		for (const raw of updates.messages) {
			const normalized = normalizeInbound(raw, now());
			if (normalized.kind !== "message") {
				logger.debug("Skipped an iLink message", { reason: normalized.reason });
				continue;
			}
			const message = normalized.message;
			if (message.contextToken) {
				latestContextTokens.set(message.fromUserId, message.contextToken);
			}
			normalizedEntries.push({ raw, message });
		}
		if (current.mediaEnabled && normalizedEntries.length > 0) {
			const authorizedEntries = normalizedEntries.filter(({ message }) =>
				isAllowedPeer(message.fromUserId, current.allowedUsers ?? null, credentials.ownerUserId ?? null),
			);
			if (authorizedEntries.length > 0) {
				await bridgeInboundMedia(authorizedEntries);
				if (stop.signal.aborted) return;
			}
		}
		const messages = normalizedEntries.map((entry) => entry.message);
		if (messages.length === 0) {
			// Keep cursor progress in memory when a poll brings no messages so an
			// idle DO never wakes up just to write an empty cursor advance.
			pollCursor = updates.cursor;
			const elapsed = now() - startedAt;
			if (minEmptyPollMs > 0 && elapsed < minEmptyPollMs) {
				await sleep(minEmptyPollMs - elapsed, stop.signal);
			}
			return;
		}
		const ack = await worker.postUpdates({
			cursor: persistedCursor,
			nextCursor: updates.cursor,
			messages,
		});
		status.batches += 1;
		persistedCursor = ack.cursor;
		pollCursor = ack.cursor;
		state = { ...current, cursor: ack.cursor };
		syncOutboxActivity(ack.activeTurns, ack.nextWakeAt, ack.admitted > 0 ? 1 : 0, {
			bumpEpoch: true,
		});
		if (!ack.cursorAccepted) {
			logger.warn("The durable host holds a different cursor; adopting it and refreshing state");
			lastRefreshAt = 0;
		}
	}

	async function pollLoop(): Promise<void> {
		let backoffMs = 0;
		while (!stop.signal.aborted) {
			try {
				const current =
					state === null ||
					lastRefreshAt === 0 ||
					(stateRefreshMs !== null && now() - lastRefreshAt >= stateRefreshMs)
						? await refreshState()
						: state;
				const credentials = activeCredentials();
				if (!credentials) {
					await sleep(idleDelayMs, stop.signal);
					idleDelayMs = Math.min(maxIdleRefreshMs, idleDelayMs * 2);
					lastRefreshAt = 0;
					continue;
				}
				idleDelayMs = idleRefreshMs;
				if (announcedToken !== credentials.botToken) {
					announcedToken = credentials.botToken;
					try {
						await clientFor(credentials).notifyStart(stop.signal);
					} catch (error) {
						if (stop.signal.aborted) break;
						if (error instanceof IlinkApiError && error.sessionExpired) {
							await markExpired(error.message);
							continue;
						}
						logger.debug("iLink notifystart failed; continuing to poll", {
							error: errorMessage(error),
						});
					}
				}
				await pollOnce(credentials, current);
				backoffMs = 0;
				status.lastError = null;
			} catch (error) {
				if (stop.signal.aborted) break;
				status.lastError = errorMessage(error);
				if (error instanceof IlinkApiError && error.sessionExpired) {
					await markExpired(error.message);
					continue;
				}
				backoffMs = Math.min(maxBackoffMs, backoffMs === 0 ? 1_000 : backoffMs * 2);
				logger.warn("iLink relay poll failed; backing off", {
					error: status.lastError,
					backoffMs,
				});
				await sleep(backoffMs, stop.signal);
			}
		}
	}

	async function typingTicket(client: IlinkClient, peerId: string, contextToken: string): Promise<string | null> {
		const cached = typingTickets.get(peerId);
		if (cached && now() - cached.at < TYPING_TICKET_TTL_MS) return cached.ticket;
		const ticket = await client.getTypingTicket(peerId, contextToken);
		if (ticket) typingTickets.set(peerId, { ticket, at: now() });
		return ticket;
	}

	async function deliverOutboxItem(item: IlinkOutboxItem): Promise<void> {
		const credentials = activeCredentials();
		if (!credentials) {
			throw new RelayHttpError(503, "iLink account is not active");
		}
		const client = clientFor(credentials);
		try {
			if (item.kind === "text") {
				await client.sendText({
					toUserId: item.delivery.peerId,
					contextToken: item.delivery.contextToken,
					text: item.delivery.text,
					clientId: item.delivery.clientId,
					latestContextToken: () => latestContextTokens.get(item.delivery.peerId) ?? null,
				});
				status.outboxDelivered += 1;
				return;
			}
			const ticket = await typingTicket(client, item.update.peerId, item.update.contextToken);
			if (ticket) await client.sendTyping(item.update.peerId, ticket, item.update.typing);
		} catch (error) {
			if (error instanceof IlinkApiError) {
				if (error.sessionExpired) {
					await markExpired(error.message);
					throw new RelayHttpError(503, error.message);
				}
				throw new RelayHttpError(502, error.message);
			}
			throw new RelayHttpError(502, errorMessage(error));
		}
	}

	/**
	 * On-demand outbound transport loop: when the DO has no `PIG_ILINK_RELAY_URL`,
	 * it holds outbound deliveries in its `OutboxBridge`. This loop stays parked
	 * with zero DO traffic while idle, wakes only when turns are active, and
	 * sleeps locally during retry backoffs so the Durable Object can hibernate.
	 */
	async function outboxLoop(): Promise<void> {
		let backoffMs = 0;
		while (!stop.signal.aborted) {
			try {
				if (state === null || state.transport !== "outbound" || !activeCredentials()) {
					backoffMs = 0;
					await waitForOutboxSignal(null);
					continue;
				}
				if (outboxActiveTurns <= 0) {
					backoffMs = 0;
					await waitForOutboxSignal(null);
					continue;
				}
				if (outboxNextWakeAt !== null) {
					const delayMs = outboxNextWakeAt - now();
					if (delayMs > 0) {
						await waitForOutboxSignal(delayMs + 100);
						continue;
					}
					outboxNextWakeAt = null;
				}
				const pollEpoch = outboxWorkEpoch;
				const poll = await worker.pollOutbox(outboxWaitMs, stop.signal);
				if (!poll.item) {
					syncOutboxActivity(poll.activeTurns, poll.nextWakeAt, 1, { expectedEpoch: pollEpoch });
					backoffMs = 0;
					continue;
				}
				let deliveryError: string | null = null;
				try {
					await deliverOutboxItem(poll.item);
				} catch (error) {
					deliveryError = errorMessage(error);
				}
				const ackEpoch = outboxWorkEpoch;
				const ack = await worker.ackOutbox(poll.item.id, deliveryError, true);
				syncOutboxActivity(ack.activeTurns, ack.nextWakeAt, 1, { expectedEpoch: ackEpoch });
				backoffMs = 0;
			} catch (error) {
				if (stop.signal.aborted) break;
				if (error instanceof WorkerClientError && error.status === 404) {
					syncOutboxActivity(0, null);
					lastRefreshAt = 0;
					continue;
				}
				backoffMs = Math.min(maxBackoffMs, backoffMs === 0 ? 1_000 : backoffMs * 2);
				logger.warn("iLink outbox poll failed; backing off", {
					error: errorMessage(error),
					backoffMs,
				});
				await sleep(backoffMs, stop.signal);
			}
		}
	}

	async function handleInboundHttp(path: string, body: Record<string, unknown>): Promise<unknown> {
		if (state === null) {
			try {
				await refreshState();
			} catch (error) {
				throw new RelayHttpError(503, `could not load iLink state: ${errorMessage(error)}`);
			}
		}
		const peerId = requiredString(body, "peerId", 200);
		const contextToken = requiredString(body, "contextToken", 4096);
		if (path === "/send") {
			await deliverOutboxItem({
				id: "http",
				kind: "text",
				delivery: {
					peerId,
					contextToken,
					text: requiredString(body, "text", MAX_TEXT_LENGTH),
					clientId: requiredString(body, "clientId", 200),
				},
			});
			return { ok: true };
		}
		await deliverOutboxItem({
			id: "http",
			kind: "typing",
			update: { peerId, contextToken, typing: body.typing === true },
		});
		return { ok: true };
	}

	let server: Server | null = null;
	let port: number | null = null;
	if (options.port !== null) {
		const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
			const path = request.url ?? "/";
			if (request.method === "GET" && path === "/healthz") {
				sendJson(response, 200, { ok: true, ...status });
				return;
			}
			if (request.method !== "POST" || (path !== "/send" && path !== "/typing")) {
				throw new RelayHttpError(404, "not found");
			}
			const text = await readBody(request);
			const verified = await verifyIlinkRequest(options.secret, {
				method: "POST",
				path,
				body: text,
				timestamp: request.headers[ILINK_TIMESTAMP_HEADER]?.toString() ?? null,
				signature: request.headers[ILINK_SIGNATURE_HEADER]?.toString() ?? null,
				now: now(),
			});
			if (!verified) throw new RelayHttpError(401, "invalid signature");
			sendJson(response, 200, await handleInboundHttp(path, parseObject(text)));
		};

		server = createServer((request, response) => {
			handle(request, response).catch((error) => {
				const statusCode = error instanceof RelayHttpError ? error.status : 500;
				if (statusCode >= 500) logger.warn("Relay request failed", { error: errorMessage(error) });
				if (!response.headersSent) sendJson(response, statusCode, { error: errorMessage(error) });
			});
		});
		const listenPort = options.port;
		await new Promise<void>((resolve, reject) => {
			server!.once("error", reject);
			server!.listen(listenPort, options.host ?? "0.0.0.0", () => {
				server!.off("error", reject);
				resolve();
			});
		});
		const address = server.address();
		port = typeof address === "object" && address ? address.port : listenPort;
	}

	const poll = pollLoop();
	const outbox = outboxLoop();

	return {
		port,
		status: () => ({ ...status }),
		refreshState: async () => {
			await refreshState();
		},
		close: async () => {
			stop.abort();
			await Promise.all([poll, outbox]);
			const credentials = activeCredentials();
			if (credentials && announcedToken === credentials.botToken) {
				await clientFor(credentials)
					.notifyStop()
					.catch(() => {});
			}
			if (server) {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		},
	};
}
