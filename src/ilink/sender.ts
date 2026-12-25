import { signedIlinkHeaders } from "./signing.ts";
import { errorMessage } from "../error-text.ts";

export interface IlinkTextDelivery {
	peerId: string;
	contextToken: string;
	text: string;
	/** Stable per turn and chunk, so a resent chunk carries the same ID. */
	clientId: string;
}

export interface IlinkTypingUpdate {
	peerId: string;
	contextToken: string;
	typing: boolean;
}

/** Outbound path of the durable host. It never holds the iLink bot token. */
export interface IlinkSender {
	sendText(delivery: IlinkTextDelivery): Promise<void>;
	setTyping(update: IlinkTypingUpdate): Promise<void>;
}

export class IlinkDeliveryError extends Error {
	readonly retryable: boolean;

	constructor(message: string, retryable: boolean) {
		super(message);
		this.name = "IlinkDeliveryError";
		this.retryable = retryable;
	}
}

export type IlinkOutboxItem =
	| { id: string; kind: "text"; delivery: IlinkTextDelivery }
	| { id: string; kind: "typing"; update: IlinkTypingUpdate };

export interface OutboxBridgeOptions {
	now?: () => number;
	textTimeoutMs?: number;
	typingTimeoutMs?: number;
}

/**
 * Bridges outbound WeChat replies to a relay that polls the Worker instead of
 * opening an inbound port (same zero-spin pattern as `RunnerBridge`). Because
 * `IlinkTurnDoc` checkpoints each delivered chunk with a deterministic
 * `clientId`, a restart simply re-enqueues unsent chunks safely.
 */
export class OutboxBridge {
	private readonly now: () => number;
	private readonly textTimeoutMs: number;
	private readonly typingTimeoutMs: number;
	private readonly queue: IlinkOutboxItem[] = [];
	private readonly inflight = new Map<
		string,
		{ resolve: () => void; reject: (error: Error) => void }
	>();
	private readonly pollWaiters = new Set<() => void>();
	private counter = 0;

	constructor(options: OutboxBridgeOptions = {}) {
		this.now = options.now ?? (() => Date.now());
		this.textTimeoutMs = options.textTimeoutMs ?? 45_000;
		this.typingTimeoutMs = options.typingTimeoutMs ?? 5_000;
	}

	enqueue(
		item: { kind: "text"; delivery: IlinkTextDelivery } | { kind: "typing"; update: IlinkTypingUpdate },
	): Promise<void> {
		this.counter += 1;
		const id = `${this.now().toString(36)}-${this.counter}`;
		const entry: IlinkOutboxItem = { ...item, id };
		const timeoutMs = item.kind === "text" ? this.textTimeoutMs : this.typingTimeoutMs;
		return new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.inflight.delete(id);
				const index = this.queue.findIndex((queued) => queued.id === id);
				if (index >= 0) this.queue.splice(index, 1);
				reject(
					new IlinkDeliveryError(
						`relay did not pick up ${item.kind} within ${Math.round(timeoutMs / 1000)}s`,
						true,
					),
				);
			}, timeoutMs);
			(timer as { unref?: () => void }).unref?.();
			this.inflight.set(id, {
				resolve: () => {
					clearTimeout(timer);
					resolve();
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			this.queue.push(entry);
			this.wakePollers();
		});
	}

	poll(): IlinkOutboxItem | null {
		return this.queue.shift() ?? null;
	}

	pendingCount(): number {
		return this.queue.length;
	}

	/** Wakes waiting pollers when turn activity changes (for example, all turns became idle or sleeping). */
	notify(): void {
		this.wakePollers();
	}

	waitForItem(waitMs: number): Promise<void> {
		if (waitMs <= 0 || this.queue.length > 0) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.pollWaiters.delete(done);
				resolve();
			};
			const timer = setTimeout(done, waitMs);
			(timer as { unref?: () => void }).unref?.();
			this.pollWaiters.add(done);
		});
	}

	ack(id: string, error: string | null, retryable = true): boolean {
		const waiter = this.inflight.get(id);
		if (!waiter) return false;
		this.inflight.delete(id);
		if (error !== null) {
			waiter.reject(new IlinkDeliveryError(error, retryable));
		} else {
			waiter.resolve();
		}
		return true;
	}

	private wakePollers(): void {
		for (const wake of [...this.pollWaiters]) wake();
		this.pollWaiters.clear();
	}
}

export class OutboundRelaySender implements IlinkSender {
	private readonly bridge: OutboxBridge;

	constructor(bridge: OutboxBridge) {
		this.bridge = bridge;
	}

	sendText(delivery: IlinkTextDelivery): Promise<void> {
		return this.bridge.enqueue({ kind: "text", delivery });
	}

	setTyping(update: IlinkTypingUpdate): Promise<void> {
		return this.bridge.enqueue({ kind: "typing", update });
	}
}

export interface RelaySenderOptions {
	relayUrl: string;
	secret: string;
	fetch?: typeof fetch;
	now?: () => number;
}

function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 429 || status >= 500;
}

/** Sends directly to an inbound relay over HTTPS, keeping one egress IP for iLink. */
export class RelaySender implements IlinkSender {
	private readonly relayUrl: URL;
	private readonly secret: string;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => number;

	constructor(options: RelaySenderOptions) {
		this.relayUrl = new URL(
			options.relayUrl.endsWith("/") ? options.relayUrl : `${options.relayUrl}/`,
		);
		this.secret = options.secret;
		this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
		this.now = options.now ?? (() => Date.now());
	}

	private async post(path: string, payload: unknown): Promise<void> {
		const url = new URL(path.replace(/^\//, ""), this.relayUrl);
		const body = JSON.stringify(payload);
		const signature = await signedIlinkHeaders(
			this.secret,
			{ method: "POST", path: `${url.pathname}${url.search}`, body },
			this.now(),
		);
		let response: Response;
		try {
			response = await this.fetchImpl(url, {
				method: "POST",
				headers: { "content-type": "application/json", ...signature },
				body,
			});
		} catch (error) {
			throw new IlinkDeliveryError(
				`relay unreachable: ${errorMessage(error)}`,
				true,
			);
		}
		if (response.ok) return;
		const detail = (await response.text()).slice(0, 500);
		throw new IlinkDeliveryError(
			`relay ${path} returned ${response.status}${detail ? `: ${detail}` : ""}`,
			isRetryableStatus(response.status),
		);
	}

	sendText(delivery: IlinkTextDelivery): Promise<void> {
		return this.post("/send", delivery);
	}

	setTyping(update: IlinkTypingUpdate): Promise<void> {
		return this.post("/typing", update);
	}
}
