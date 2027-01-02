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
const DEFAULT_IDLE_REFRESH_MS = 30_000;
const DEFAULT_MAX_IDLE_REFRESH_MS = 10 * 60_000;
const DEFAULT_OUTBOX_WAIT_MS = 20_000;
const DEFAULT_MIN_EMPTY_POLL_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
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

export type RelayConfigInput = Pick<
	RelayOptions,
	| "now"
	| "idleRefreshMs"
	| "maxIdleRefreshMs"
	| "stateRefreshMs"
	| "outboxWaitMs"
	| "minEmptyPollMs"
	| "maxBackoffMs"
	| "mediaConcurrency"
	| "cdnBaseUrl"
	| "fetch"
>;

export interface ResolvedRelayConfig {
	now: () => number;
	idleRefreshMs: number;
	maxIdleRefreshMs: number;
	stateRefreshMs: number | null;
	outboxWaitMs: number;
	minEmptyPollMs: number;
	maxBackoffMs: number;
	mediaConcurrency: number;
	cdnBaseUrl: string | undefined;
	fetch: typeof fetch | undefined;
}

interface RelayRuntimeContext {
	config: ResolvedRelayConfig;
	session: RelaySessionState;
	outboxSignal: OutboxSignal;
	idleBackoff: IdleBackoff;
	stopSignal: AbortSignal;
	worker: IlinkWorkerClient;
	logger: Logger;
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
 * Normalizes optional `RelayOptions` fields into a flat, fully-defaulted config object.
 */
export function resolveRelayConfig(options: RelayConfigInput): ResolvedRelayConfig {
	const idleRefreshMs = options.idleRefreshMs ?? DEFAULT_IDLE_REFRESH_MS;
	let maxIdleRefreshMs: number;
	if (options.maxIdleRefreshMs !== undefined) {
		maxIdleRefreshMs = options.maxIdleRefreshMs;
	} else if (options.idleRefreshMs !== undefined) {
		maxIdleRefreshMs = options.idleRefreshMs;
	} else {
		maxIdleRefreshMs = Math.max(idleRefreshMs, DEFAULT_MAX_IDLE_REFRESH_MS);
	}
	const stateRefreshMs =
		options.stateRefreshMs !== undefined &&
		options.stateRefreshMs !== null &&
		options.stateRefreshMs > 0
			? options.stateRefreshMs
			: null;

	return {
		now: options.now ?? (() => Date.now()),
		idleRefreshMs,
		maxIdleRefreshMs,
		stateRefreshMs,
		outboxWaitMs: options.outboxWaitMs ?? DEFAULT_OUTBOX_WAIT_MS,
		minEmptyPollMs: options.minEmptyPollMs ?? DEFAULT_MIN_EMPTY_POLL_MS,
		maxBackoffMs: options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
		mediaConcurrency: normalizeMediaConcurrency(options.mediaConcurrency),
		cdnBaseUrl: options.cdnBaseUrl,
		fetch: options.fetch,
	};
}

/**
 * Encapsulates exponential idle refresh backoff while the relay has no active credentials.
 */
export class IdleBackoff {
	readonly #initialMs: number;
	readonly #maxMs: number;
	#delayMs: number;

	constructor(initialMs: number, maxMs: number) {
		this.#initialMs = initialMs;
		this.#maxMs = maxMs;
		this.#delayMs = initialMs;
	}

	current(): number {
		return this.#delayMs;
	}

	advance(): number {
		this.#delayMs = Math.min(this.#maxMs, this.#delayMs * 2);
		return this.#delayMs;
	}

	reset(): void {
		this.#delayMs = this.#initialMs;
	}
}

async function pollOnce(
	ctx: RelayRuntimeContext,
	credentials: IlinkCredentialsInput,
	current: IlinkRelayState,
	longPollMs: number,
	onLongPollMs: (ms: number) => void,
): Promise<void> {
	const { config, session, outboxSignal, stopSignal, worker, logger } = ctx;
	const startedAt = config.now();
	const updates = await session
		.clientFor(credentials)
		.getUpdates(session.currentPollCursor(), stopSignal, longPollMs);
	onLongPollMs(clampLongPollMs(updates.longPollMs));
	session.recordPoll();

	const normalizedEntries: InboundMediaEntry[] = [];
	for (const raw of updates.messages) {
		const normalized = normalizeInbound(raw, config.now());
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
				signal: stopSignal,
				mediaConcurrency: config.mediaConcurrency,
				...(config.cdnBaseUrl ? { cdnBaseUrl: config.cdnBaseUrl } : {}),
				...(config.fetch ? { fetch: config.fetch } : {}),
			});
			if (stopSignal.aborted) return;
		}
	}

	const messages = normalizedEntries.map((entry) => entry.message);
	if (messages.length === 0) {
		// Keep cursor progress in memory when a poll brings no messages so an
		// idle DO never wakes up just to write an empty cursor advance.
		session.advancePollCursor(updates.cursor);
		const elapsed = config.now() - startedAt;
		if (config.minEmptyPollMs > 0 && elapsed < config.minEmptyPollMs) {
			await sleep(config.minEmptyPollMs - elapsed, stopSignal);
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

async function runPollLoop(ctx: RelayRuntimeContext): Promise<void> {
	const { config, session, idleBackoff, stopSignal, logger } = ctx;
	let backoffMs = 0;
	let longPollMs = DEFAULT_LONG_POLL_MS;
	while (!stopSignal.aborted) {
		try {
			const current = await session.ensureState(config.stateRefreshMs);
			const credentials = session.activeCredentials();
			if (!credentials) {
				await sleep(idleBackoff.current(), stopSignal);
				idleBackoff.advance();
				session.invalidateRefresh();
				continue;
			}
			idleBackoff.reset();
			const announced = await session.ensureAnnounced(credentials, stopSignal);
			if (!announced) continue;
			await pollOnce(ctx, credentials, current, longPollMs, (nextLongPollMs) => {
				longPollMs = nextLongPollMs;
			});
			backoffMs = 0;
			session.setLastError(null);
		} catch (error) {
			if (stopSignal.aborted) break;
			const message = errorMessage(error);
			session.setLastError(message);
			if (error instanceof IlinkApiError && error.sessionExpired) {
				await session.markExpired(error.message);
				continue;
			}
			backoffMs = nextExponentialBackoffMs(backoffMs, config.maxBackoffMs);
			logger.warn("iLink relay poll failed; backing off", {
				error: message,
				backoffMs,
			});
			await sleep(backoffMs, stopSignal);
		}
	}
}

/**
 * On-demand outbound transport loop: when the DO has no `PIG_ILINK_RELAY_URL`,
 * it holds outbound deliveries in its `OutboxBridge`. This loop stays parked
 * with zero DO traffic while idle, wakes only when turns are active, and
 * sleeps locally during retry backoffs so the Durable Object can hibernate.
 */
async function runOutboxLoop(ctx: RelayRuntimeContext): Promise<void> {
	const { config, session, outboxSignal, stopSignal, worker, logger } = ctx;
	let backoffMs = 0;
	while (!stopSignal.aborted) {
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
			const poll = await worker.pollOutbox(config.outboxWaitMs, stopSignal);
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
			if (stopSignal.aborted) break;
			if (error instanceof WorkerClientError && error.status === 404) {
				outboxSignal.clear();
				session.invalidateRefresh();
				continue;
			}
			backoffMs = nextExponentialBackoffMs(backoffMs, config.maxBackoffMs);
			logger.warn("iLink outbox poll failed; backing off", {
				error: errorMessage(error),
				backoffMs,
			});
			await sleep(backoffMs, stopSignal);
		}
	}
}

/**
 * The stateless iLink relay: holds the single `getupdates` long poll, turns
 * each batch into a signed push to the durable host, optionally decrypts
 * inbound media to R2, and delivers outbound messages either via inbound HTTP
 * callbacks or zero-port outbound outbox polling.
 */
export async function startRelay(options: RelayOptions): Promise<RunningRelay> {
	const { logger, worker } = options;
	const config = resolveRelayConfig(options);
	const stop = new AbortController();
	const outboxSignal = new OutboxSignal({ signal: stop.signal, now: config.now });
	const idleBackoff = new IdleBackoff(config.idleRefreshMs, config.maxIdleRefreshMs);
	const session = new RelaySessionState({
		worker,
		logger,
		now: config.now,
		...(config.fetch ? { fetch: config.fetch } : {}),
		...(options.channelVersion ? { channelVersion: options.channelVersion } : {}),
		onActivity: (activeTurns, nextWakeAt, fallbackActive, syncOptions) => {
			outboxSignal.sync(activeTurns, nextWakeAt, fallbackActive, syncOptions);
		},
		onSessionExpired: () => {
			idleBackoff.reset();
		},
	});

	const ctx: RelayRuntimeContext = {
		config,
		session,
		outboxSignal,
		idleBackoff,
		stopSignal: stop.signal,
		worker,
		logger,
	};

	const httpServer =
		options.port !== null
			? await startRelayHttpServer({
					port: options.port,
					...(options.host !== undefined ? { host: options.host } : {}),
					secret: options.secret,
					logger,
					now: config.now,
					status: () => session.statusSnapshot(),
					ensureStateLoaded: async () => {
						if (session.currentState() === null) {
							await session.refreshState();
						}
					},
					deliverOutboxItem: (item) => session.deliverOutboxItem(item),
				})
			: null;

	const poll = runPollLoop(ctx);
	const outbox = runOutboxLoop(ctx);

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
