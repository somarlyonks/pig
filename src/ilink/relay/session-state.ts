import { errorMessage } from "../../error-text.ts";
import type { Logger } from "../../logger.ts";
import type { IlinkCredentialsInput, IlinkRelayState } from "../contracts.ts";
import { IlinkApiError, IlinkClient, type IlinkCredentials } from "../protocol.ts";
import type { IlinkOutboxItem } from "../sender.ts";
import type { IlinkWorkerClient } from "./worker-client.ts";

const TYPING_TICKET_TTL_MS = 10 * 60_000;

export interface RelayStatus {
	status: IlinkRelayState["status"] | "starting";
	transport: "inbound" | "outbound" | "unknown";
	polls: number;
	batches: number;
	outboxDelivered: number;
	lastError: string | null;
}

export type RelayDeliveryErrorReason = "not_active" | "session_expired" | "upstream_failed";

export class RelayDeliveryError extends Error {
	readonly reason: RelayDeliveryErrorReason;

	constructor(reason: RelayDeliveryErrorReason, message: string) {
		super(message);
		this.name = "RelayDeliveryError";
		this.reason = reason;
	}
}

export interface RelaySessionStateOptions {
	worker: Pick<IlinkWorkerClient, "state" | "postStatus">;
	logger: Logger;
	now?: () => number;
	fetch?: typeof fetch;
	channelVersion?: string;
	onActivity?: (
		activeTurns: number | undefined,
		nextWakeAt: number | null | undefined,
		fallbackActive?: number,
		options?: { bumpEpoch?: boolean },
	) => void;
	onSessionExpired?: () => void;
}

/**
 * Holds in-memory relay session state (credentials, cursors, cached typing
 * tickets, latest context tokens, status counters) and performs transport-
 * agnostic outbound delivery to the iLink API.
 */
export class RelaySessionState {
	private readonly worker: Pick<IlinkWorkerClient, "state" | "postStatus">;
	private readonly logger: Logger;
	private readonly now: () => number;
	private readonly fetchImpl: typeof fetch | undefined;
	private readonly channelVersion: string | undefined;
	private readonly onActivity: RelaySessionStateOptions["onActivity"];
	private readonly onSessionExpired: RelaySessionStateOptions["onSessionExpired"];
	private readonly typingTickets = new Map<string, { ticket: string; at: number }>();
	private readonly latestContextTokens = new Map<string, string>();
	private announcedToken: string | null = null;
	private readonly status: RelayStatus = {
		status: "starting",
		transport: "unknown",
		polls: 0,
		batches: 0,
		outboxDelivered: 0,
		lastError: null,
	};
	private state: IlinkRelayState | null = null;
	private persistedCursor = "";
	private pollCursor = "";
	private lastRefreshAt = 0;
	private inFlightRefresh: Promise<IlinkRelayState> | null = null;

	constructor(options: RelaySessionStateOptions) {
		this.worker = options.worker;
		this.logger = options.logger;
		this.now = options.now ?? (() => Date.now());
		this.fetchImpl = options.fetch;
		this.channelVersion = options.channelVersion;
		this.onActivity = options.onActivity;
		this.onSessionExpired = options.onSessionExpired;
	}

	currentState(): IlinkRelayState | null {
		return this.state;
	}

	currentPollCursor(): string {
		return this.pollCursor;
	}

	currentPersistedCursor(): string {
		return this.persistedCursor;
	}

	statusSnapshot(): RelayStatus {
		return { ...this.status };
	}

	activeCredentials(): IlinkCredentialsInput | null {
		return this.state?.status === "active" && this.state.credentials
			? this.state.credentials
			: null;
	}

	isOutboundActive(): boolean {
		return (
			this.state !== null &&
			this.state.transport === "outbound" &&
			this.activeCredentials() !== null
		);
	}

	needsRefresh(stateRefreshMs: number | null): boolean {
		return (
			this.state === null ||
			this.lastRefreshAt === 0 ||
			(stateRefreshMs !== null && this.now() - this.lastRefreshAt >= stateRefreshMs)
		);
	}

	invalidateRefresh(): void {
		this.lastRefreshAt = 0;
	}

	async ensureState(stateRefreshMs: number | null): Promise<IlinkRelayState> {
		if (this.state === null || this.needsRefresh(stateRefreshMs)) {
			return this.refreshState();
		}
		return this.state;
	}

	clientFor(credentials: IlinkCredentials): IlinkClient {
		return IlinkClient.withCredentials(credentials, {
			...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
			...(this.channelVersion ? { channelVersion: this.channelVersion } : {}),
		});
	}

	async refreshState(): Promise<IlinkRelayState> {
		if (this.inFlightRefresh) return this.inFlightRefresh;
		this.inFlightRefresh = (async () => {
			const next = await this.worker.state();
			const tokenChanged = this.state?.credentials?.botToken !== next.credentials?.botToken;
			if (tokenChanged) {
				this.typingTickets.clear();
				this.latestContextTokens.clear();
				this.announcedToken = null;
				if (next.credentials) {
					this.logger.info("Using iLink credentials from the durable host", {
						botId: next.credentials.botId,
						transport: next.transport,
						mediaEnabled: next.mediaEnabled,
					});
				}
			}
			if (this.state === null || tokenChanged || next.cursor !== this.persistedCursor) {
				this.persistedCursor = next.cursor;
				this.pollCursor = next.cursor;
			}
			this.state = next;
			this.status.status = next.status;
			this.status.transport = next.transport;
			this.lastRefreshAt = this.now();
			this.onActivity?.(next.activeTurns, next.nextWakeAt, 0, { bumpEpoch: true });
			return next;
		})().finally(() => {
			this.inFlightRefresh = null;
		});
		return this.inFlightRefresh;
	}

	async markExpired(reason: string): Promise<void> {
		if (this.state) this.state = { ...this.state, status: "expired" };
		this.status.status = "expired";
		this.onSessionExpired?.();
		this.onActivity?.(0, null);
		this.logger.warn("iLink session expired; run the login command again", { reason });
		try {
			await this.worker.postStatus("expired", reason.slice(0, 500));
		} catch (error) {
			this.logger.warn("Could not report the expired session", { error: errorMessage(error) });
		}
	}

	recordPoll(): void {
		this.status.polls += 1;
	}

	recordContextToken(userId: string, contextToken: string): void {
		this.latestContextTokens.set(userId, contextToken);
	}

	advancePollCursor(cursor: string): void {
		this.pollCursor = cursor;
	}

	commitBatch(current: IlinkRelayState, ackCursor: string, cursorAccepted: boolean): void {
		this.status.batches += 1;
		this.persistedCursor = ackCursor;
		this.pollCursor = ackCursor;
		this.state = { ...current, cursor: ackCursor };
		if (!cursorAccepted) {
			this.logger.warn("The durable host holds a different cursor; adopting it and refreshing state");
			this.lastRefreshAt = 0;
		}
	}

	setLastError(error: string | null): void {
		this.status.lastError = error;
	}

	/**
	 * Announces relay startup once per bot token. Returns `false` if the session
	 * expired or the signal aborted, so the poll loop can re-evaluate state.
	 */
	async ensureAnnounced(credentials: IlinkCredentialsInput, signal: AbortSignal): Promise<boolean> {
		if (this.announcedToken === credentials.botToken) return true;
		this.announcedToken = credentials.botToken;
		try {
			await this.clientFor(credentials).notifyStart(signal);
			return true;
		} catch (error) {
			if (signal.aborted) return false;
			if (error instanceof IlinkApiError && error.sessionExpired) {
				await this.markExpired(error.message);
				return false;
			}
			this.logger.debug("iLink notifystart failed; continuing to poll", {
				error: errorMessage(error),
			});
			return true;
		}
	}

	async notifyStopIfAnnounced(): Promise<void> {
		const credentials = this.activeCredentials();
		if (credentials && this.announcedToken === credentials.botToken) {
			await this.clientFor(credentials)
				.notifyStop()
				.catch(() => {});
		}
	}

	private async typingTicket(
		client: IlinkClient,
		peerId: string,
		contextToken: string,
	): Promise<string | null> {
		const cached = this.typingTickets.get(peerId);
		if (cached && this.now() - cached.at < TYPING_TICKET_TTL_MS) return cached.ticket;
		const ticket = await client.getTypingTicket(peerId, contextToken);
		if (ticket) this.typingTickets.set(peerId, { ticket, at: this.now() });
		return ticket;
	}

	async deliverOutboxItem(item: IlinkOutboxItem): Promise<void> {
		const credentials = this.activeCredentials();
		if (!credentials) {
			throw new RelayDeliveryError("not_active", "iLink account is not active");
		}
		const client = this.clientFor(credentials);
		try {
			if (item.kind === "text") {
				await client.sendText({
					toUserId: item.delivery.peerId,
					contextToken: item.delivery.contextToken,
					text: item.delivery.text,
					clientId: item.delivery.clientId,
					latestContextToken: () => this.latestContextTokens.get(item.delivery.peerId) ?? null,
				});
				this.status.outboxDelivered += 1;
				return;
			}
			const ticket = await this.typingTicket(client, item.update.peerId, item.update.contextToken);
			if (ticket) await client.sendTyping(item.update.peerId, ticket, item.update.typing);
		} catch (error) {
			if (error instanceof IlinkApiError) {
				if (error.sessionExpired) {
					await this.markExpired(error.message);
					throw new RelayDeliveryError("session_expired", error.message);
				}
				throw new RelayDeliveryError("upstream_failed", error.message);
			}
			throw new RelayDeliveryError("upstream_failed", errorMessage(error));
		}
	}
}
