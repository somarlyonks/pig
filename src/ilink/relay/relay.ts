import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger } from "../../logger.ts";
import {
	normalizeInbound,
	type IlinkInboundMessage,
	type IlinkMediaRef,
} from "../messages.ts";
import { IlinkApiError, IlinkClient, type IlinkCredentials } from "../protocol.ts";
import type { IlinkRelayState } from "../runtime.ts";
import type { IlinkOutboxItem } from "../sender.ts";
import { ILINK_SIGNATURE_HEADER, ILINK_TIMESTAMP_HEADER, verifyIlinkRequest } from "../signing.ts";
import { downloadAndDecryptMedia, extractRawMedia } from "./media-crypto.ts";
import type { IlinkWorkerClient } from "./worker-client.ts";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 4_000;
const TYPING_TICKET_TTL_MS = 12 * 60 * 60_000;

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
	/** How often an account without usable credentials re-reads its state. */
	idleRefreshMs?: number;
	/** How often an active relay re-reads its state to pick up a new login. */
	stateRefreshMs?: number;
	/** Wait duration for outbound outbox long polls. */
	outboxWaitMs?: number;
	maxBackoffMs?: number;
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

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function safeMediaKey(messageId: string, index: number, kind: string): string {
	const clean = messageId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
	return `${clean}-${index}.${kind}`;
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
	const stateRefreshMs = options.stateRefreshMs ?? 60_000;
	const outboxWaitMs = options.outboxWaitMs ?? 20_000;
	const maxBackoffMs = options.maxBackoffMs ?? 30_000;
	const stop = new AbortController();
	const typingTickets = new Map<string, { ticket: string; at: number }>();
	const status: RelayStatus = {
		status: "starting",
		transport: "unknown",
		polls: 0,
		batches: 0,
		outboxDelivered: 0,
		lastError: null,
	};
	let state: IlinkRelayState | null = null;
	let lastRefreshAt = 0;
	let longPollMs = 35_000;
	let inFlightRefresh: Promise<IlinkRelayState> | null = null;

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
			if (state?.credentials?.botToken !== next.credentials?.botToken) {
				typingTickets.clear();
				if (next.credentials) {
					logger.info("Using iLink credentials from the durable host", {
						botId: next.credentials.botId,
						transport: next.transport,
						mediaEnabled: next.mediaEnabled,
					});
				}
			}
			state = next;
			status.status = next.status;
			status.transport = next.transport;
			lastRefreshAt = now();
			return next;
		})().finally(() => {
			inFlightRefresh = null;
		});
		return inFlightRefresh;
	}

	async function markExpired(reason: string): Promise<void> {
		if (state) state = { ...state, status: "expired" };
		status.status = "expired";
		logger.warn("iLink session expired; run the login command again", { reason });
		try {
			await worker.postStatus("expired", reason.slice(0, 500));
		} catch (error) {
			logger.warn("Could not report the expired session", { error: errorText(error) });
		}
	}

	function activeCredentials(): IlinkCredentials | null {
		return state?.status === "active" && state.credentials ? state.credentials : null;
	}

	async function bridgeInboundMedia(
		rawMessage: Parameters<typeof extractRawMedia>[0],
		messageId: string,
	): Promise<IlinkMediaRef[]> {
		const descriptors = extractRawMedia(rawMessage);
		if (descriptors.length === 0) return [];
		const refs: IlinkMediaRef[] = [];
		for (let index = 0; index < descriptors.length; index += 1) {
			const descriptor = descriptors[index];
			if (!descriptor) continue;
			try {
				const plaintext = await downloadAndDecryptMedia(descriptor, {
					...(options.cdnBaseUrl ? { cdnBaseUrl: options.cdnBaseUrl } : {}),
					...(options.fetch ? { fetch: options.fetch } : {}),
					signal: stop.signal,
				});
				const uploaded = await worker.putMedia(
					safeMediaKey(messageId, index, descriptor.kind),
					plaintext,
					descriptor.contentType,
				);
				refs.push({
					key: uploaded.key,
					kind: descriptor.kind,
					fileName: descriptor.fileName,
					contentType: descriptor.contentType,
					size: uploaded.size,
				});
			} catch (error) {
				logger.warn("Could not bridge inbound iLink media; keeping text placeholder", {
					messageId,
					kind: descriptor.kind,
					error: errorText(error),
				});
			}
		}
		return refs;
	}

	async function pollOnce(credentials: IlinkCredentials, current: IlinkRelayState): Promise<void> {
		const updates = await clientFor(credentials).getUpdates(
			current.cursor,
			stop.signal,
			longPollMs,
		);
		longPollMs = updates.longPollMs;
		status.polls += 1;
		const messages: IlinkInboundMessage[] = [];
		for (const raw of updates.messages) {
			const normalized = normalizeInbound(raw, now());
			if (normalized.kind !== "message") {
				logger.debug("Skipped an iLink message", { reason: normalized.reason });
				continue;
			}
			const message = normalized.message;
			if (current.mediaEnabled) {
				const media = await bridgeInboundMedia(raw, message.messageId);
				if (media.length > 0) message.media = media;
			}
			messages.push(message);
		}
		if (messages.length === 0 && updates.cursor === current.cursor) return;
		const ack = await worker.postUpdates({
			cursor: current.cursor,
			nextCursor: updates.cursor,
			messages,
		});
		status.batches += 1;
		if (!ack.cursorAccepted) {
			logger.warn("The durable host holds a different cursor; adopting it");
		}
		state = { ...current, cursor: ack.cursor };
	}

	async function pollLoop(): Promise<void> {
		let backoffMs = 0;
		while (!stop.signal.aborted) {
			try {
				const current =
					state === null || now() - lastRefreshAt >= stateRefreshMs ? await refreshState() : state;
				const credentials = activeCredentials();
				if (!credentials) {
					await sleep(idleRefreshMs, stop.signal);
					lastRefreshAt = 0;
					continue;
				}
				await pollOnce(credentials, current);
				backoffMs = 0;
				status.lastError = null;
			} catch (error) {
				if (stop.signal.aborted) break;
				status.lastError = errorText(error);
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
			throw new RelayHttpError(502, errorText(error));
		}
	}

	/**
	 * Outbound transport loop: when the DO has no `PIG_ILINK_RELAY_URL`, it holds
	 * outbound deliveries in its `OutboxBridge` and this loop polls and delivers
	 * them without requiring any inbound port on the relay host.
	 */
	async function outboxLoop(): Promise<void> {
		let backoffMs = 0;
		while (!stop.signal.aborted) {
			try {
				if (state === null) {
					await sleep(50, stop.signal);
					continue;
				}
				if (state.transport !== "outbound" || !activeCredentials()) {
					await sleep(idleRefreshMs, stop.signal);
					continue;
				}
				const item = await worker.pollOutbox(outboxWaitMs, stop.signal);
				if (!item) {
					backoffMs = 0;
					continue;
				}
				let deliveryError: string | null = null;
				try {
					await deliverOutboxItem(item);
				} catch (error) {
					deliveryError = errorText(error);
				}
				await worker.ackOutbox(item.id, deliveryError, true);
				backoffMs = 0;
			} catch (error) {
				if (stop.signal.aborted) break;
				backoffMs = Math.min(maxBackoffMs, backoffMs === 0 ? 1_000 : backoffMs * 2);
				logger.warn("iLink outbox poll failed; backing off", {
					error: errorText(error),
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
				throw new RelayHttpError(503, `could not load iLink state: ${errorText(error)}`);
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
				if (statusCode >= 500) logger.warn("Relay request failed", { error: errorText(error) });
				if (!response.headersSent) sendJson(response, statusCode, { error: errorText(error) });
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
		close: async () => {
			stop.abort();
			await Promise.all([poll, outbox]);
			if (server) {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		},
	};
}
