import { errorMessage } from "../../error-text.ts";
import type { Logger } from "../../logger.ts";
import { sleep } from "../../sleep.ts";
import { isAllowedPeer, type IlinkCredentialsInput, type IlinkRelayState } from "../contracts.ts";
import { normalizeInbound } from "../messages.ts";
import { IlinkApiError } from "../protocol.ts";
import { startRelayHttpServer } from "./http-server.ts";
import {
	bridgeInboundMedia,
	normalizeMediaConcurrency,
	type InboundMediaEntry,
} from "./media-bridge.ts";
import { OutboxSignal } from "./outbox-signal.ts";
import { RelaySessionState, type RelayStatus } from "./session-state.ts";
import { WorkerClientError, type IlinkWorkerClient } from "./worker-client.ts";

export type { RelayStatus } from "./session-state.ts";

const MIN_LONG_POLL_MS = 5_000;
const MAX_LONG_POLL_MS = 120_000;
const DEFAULT_LONG_POLL_MS = 35_000;
const DEFAULT_MAX_IDLE_REFRESH_MS = 10 * 60_000;
const DEFAULT_MIN_EMPTY_POLL_MS = 1_000;
export const DEFAULT_INITIAL_BACKOFF_MS = 1_000;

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

export interface RunningRelay {
	port: number | null;
	status(): RelayStatus;
	refreshState(): Promise<void>;
	close(): Promise<void>;
}

function clampLongPollMs(value: number): number {
	if (!Number.isFinite(value)) return DEFAULT_LONG_POLL_MS;
	return Math.min(MAX_LONG_POLL_MS, Math.max(MIN_LONG_POLL_MS, value));
}

/**
 * Computes the next exponential backoff delay in milliseconds, starting from
 * `initialMs` and doubling up to `maxBackoffMs`.
 */
export function nextExponentialBackoffMs(
	currentBackoffMs: number,
	maxBackoffMs: number,
	initialMs = DEFAULT_INITIAL_BACKOFF_MS,
): number {
	const safeMax = Math.max(0, maxBackoffMs);
	const next = currentBackoffMs <= 0 ? initialMs : currentBackoffMs * 2;
	return Math.min(safeMax, next);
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
	const mediaConcurrency = normalizeMediaConcurrency(options.mediaConcurrency);

	const stop = new AbortController();
	const outboxSignal = new OutboxSignal({ signal: stop.signal, now });
	let idleDelayMs = idleRefreshMs;
	const session = new RelaySessionState({
		worker,
		logger,
		now,
		...(options.fetch ? { fetch: options.fetch } : {}),
		...(options.channelVersion ? { channelVersion: options.channelVersion } : {}),
		onActivity: (activeTurns, nextWakeAt, fallbackActive, syncOptions) => {
			outboxSignal.sync(activeTurns, nextWakeAt, fallbackActive, syncOptions);
		},
		onSessionExpired: () => {
			idleDelayMs = idleRefreshMs;
		},
	});

	async function pollOnce(
		credentials: IlinkCredentialsInput,
		current: IlinkRelayState,
		longPollMs: number,
		onLongPollMs: (ms: number) => void,
	): Promise<void> {
		const startedAt = now();
		const updates = await session
			.clientFor(credentials)
			.getUpdates(session.currentPollCursor(), stop.signal, longPollMs);
		onLongPollMs(clampLongPollMs(updates.longPollMs));
		session.recordPoll();

		const normalizedEntries: InboundMediaEntry[] = [];
		for (const raw of updates.messages) {
			const normalized = normalizeInbound(raw, now());
			if (normalized.kind !== "message") {
				logger.debug("Skipped an iLink message", { reason: normalized.reason });
				continue;
			}
			const message = normalized.message;
			if (message.contextToken) {
				session.recordContextToken(message.fromUserId, message.contextToken);
			}
			normalizedEntries.push({ raw, message });
		}

		if (current.mediaEnabled && normalizedEntries.length > 0) {
			const authorizedEntries = normalizedEntries.filter(({ message }) =>
				isAllowedPeer(
					message.fromUserId,
					current.allowedUsers ?? null,
					credentials.ownerUserId ?? null,
				),
			);
			if (authorizedEntries.length > 0) {
				await bridgeInboundMedia(authorizedEntries, {
					putMedia: (key, bytes, contentType) => worker.putMedia(key, bytes, contentType),
					logger,
					signal: stop.signal,
					mediaConcurrency,
					...(options.cdnBaseUrl ? { cdnBaseUrl: options.cdnBaseUrl } : {}),
					...(options.fetch ? { fetch: options.fetch } : {}),
				});
				if (stop.signal.aborted) return;
			}
		}

		const messages = normalizedEntries.map((entry) => entry.message);
		if (messages.length === 0) {
			// Keep cursor progress in memory when a poll brings no messages so an
			// idle DO never wakes up just to write an empty cursor advance.
			session.advancePollCursor(updates.cursor);
			const elapsed = now() - startedAt;
			if (minEmptyPollMs > 0 && elapsed < minEmptyPollMs) {
				await sleep(minEmptyPollMs - elapsed, stop.signal);
			}
			return;
		}

		const ack = await worker.postUpdates({
			cursor: session.currentPersistedCursor(),
			nextCursor: updates.cursor,
			messages,
		});
		session.commitBatch(current, ack.cursor, ack.cursorAccepted);
		outboxSignal.sync(ack.activeTurns, ack.nextWakeAt, ack.admitted > 0 ? 1 : 0, {
			bumpEpoch: true,
		});
	}

	async function pollLoop(): Promise<void> {
		let backoffMs = 0;
		let longPollMs = DEFAULT_LONG_POLL_MS;
		while (!stop.signal.aborted) {
			try {
				const current = await session.ensureState(stateRefreshMs);
				const credentials = session.activeCredentials();
				if (!credentials) {
					await sleep(idleDelayMs, stop.signal);
					idleDelayMs = Math.min(maxIdleRefreshMs, idleDelayMs * 2);
					session.invalidateRefresh();
					continue;
				}
				idleDelayMs = idleRefreshMs;
				const announced = await session.ensureAnnounced(credentials, stop.signal);
				if (!announced) continue;
				await pollOnce(credentials, current, longPollMs, (nextLongPollMs) => {
					longPollMs = nextLongPollMs;
				});
				backoffMs = 0;
				session.setLastError(null);
			} catch (error) {
				if (stop.signal.aborted) break;
				const message = errorMessage(error);
				session.setLastError(message);
				if (error instanceof IlinkApiError && error.sessionExpired) {
					await session.markExpired(error.message);
					continue;
				}
				backoffMs = nextExponentialBackoffMs(backoffMs, maxBackoffMs);
				logger.warn("iLink relay poll failed; backing off", {
					error: message,
					backoffMs,
				});
				await sleep(backoffMs, stop.signal);
			}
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
				if (!session.isOutboundActive() || !outboxSignal.hasActiveTurns()) {
					backoffMs = 0;
					await outboxSignal.wait(null);
					continue;
				}
				if (await outboxSignal.waitUntilDue()) {
					continue;
				}
				const syncPollResult = outboxSignal.captureSync();
				const poll = await worker.pollOutbox(outboxWaitMs, stop.signal);
				if (!poll.item) {
					syncPollResult(poll.activeTurns, poll.nextWakeAt, 1);
					backoffMs = 0;
					continue;
				}
				let deliveryError: string | null = null;
				try {
					await session.deliverOutboxItem(poll.item);
				} catch (error) {
					deliveryError = errorMessage(error);
				}
				const syncAckResult = outboxSignal.captureSync();
				const ack = await worker.ackOutbox(poll.item.id, deliveryError, true);
				syncAckResult(ack.activeTurns, ack.nextWakeAt, 1);
				backoffMs = 0;
			} catch (error) {
				if (stop.signal.aborted) break;
				if (error instanceof WorkerClientError && error.status === 404) {
					outboxSignal.clear();
					session.invalidateRefresh();
					continue;
				}
				backoffMs = nextExponentialBackoffMs(backoffMs, maxBackoffMs);
				logger.warn("iLink outbox poll failed; backing off", {
					error: errorMessage(error),
					backoffMs,
				});
				await sleep(backoffMs, stop.signal);
			}
		}
	}

	const httpServer =
		options.port !== null
			? await startRelayHttpServer({
					port: options.port,
					...(options.host !== undefined ? { host: options.host } : {}),
					secret: options.secret,
					logger,
					now,
					status: () => session.statusSnapshot(),
					ensureStateLoaded: async () => {
						if (session.currentState() === null) {
							await session.refreshState();
						}
					},
					deliverOutboxItem: (item) => session.deliverOutboxItem(item),
				})
			: null;

	const poll = pollLoop();
	const outbox = outboxLoop();

	return {
		port: httpServer?.port ?? null,
		status: () => session.statusSnapshot(),
		refreshState: async () => {
			await session.refreshState();
		},
		close: async () => {
			stop.abort();
			await Promise.all([poll, outbox]);
			await session.notifyStopIfAnnounced();
			if (httpServer) {
				await httpServer.close();
			}
		},
	};
}
