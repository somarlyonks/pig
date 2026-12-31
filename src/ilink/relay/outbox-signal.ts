export interface OutboxSignalOptions {
	signal: AbortSignal;
	now?: () => number;
}

export interface SyncOutboxOptions {
	bumpEpoch?: boolean;
	expectedEpoch?: number;
}

export type EpochBoundOutboxSync = (
	activeTurns: number | undefined,
	nextWakeAt: number | null | undefined,
	fallbackActive?: number,
) => void;

/**
 * Coordinates on-demand outbox polling so the relay stays parked with zero
 * Durable Object traffic when idle, wakes when new turns arrive, and never
 * lets a stale poll/ack overwrite fresher work admitted concurrently.
 */
export class OutboxSignal {
	private readonly signal: AbortSignal;
	private readonly now: () => number;
	private activeTurns = 0;
	private nextWakeAt: number | null = null;
	private workEpoch = 0;
	private signalVersion = 0;
	private readonly waiters = new Set<() => void>();

	constructor(options: OutboxSignalOptions) {
		this.signal = options.signal;
		this.now = options.now ?? (() => Date.now());
	}

	hasActiveTurns(): boolean {
		return this.activeTurns > 0;
	}

	wake(): void {
		this.signalVersion += 1;
		for (const notify of [...this.waiters]) notify();
		this.waiters.clear();
	}

	clear(): void {
		this.sync(0, null);
	}

	sync(
		activeTurns: number | undefined,
		nextWakeAt: number | null | undefined,
		fallbackActive = 0,
		options?: SyncOutboxOptions,
	): void {
		const nextActive = typeof activeTurns === "number" ? activeTurns : fallbackActive;
		const nextWake = typeof nextWakeAt === "number" ? nextWakeAt : null;
		if (options?.bumpEpoch && nextActive > 0) {
			this.workEpoch += 1;
		}
		// Never let an older outbox poll/ack overwrite fresher work admitted concurrently.
		if (
			options?.expectedEpoch !== undefined &&
			options.expectedEpoch !== this.workEpoch &&
			(nextActive <= 0 || nextWake !== null)
		) {
			return;
		}
		const changed = nextActive !== this.activeTurns || nextWake !== this.nextWakeAt;
		this.activeTurns = nextActive;
		this.nextWakeAt = nextWake;
		if (changed || nextActive > 0) this.wake();
	}

	/**
	 * Captures the current work epoch so an in-flight outbox poll or ack can
	 * apply its response without exposing epoch state to the caller.
	 */
	captureSync(): EpochBoundOutboxSync {
		const expectedEpoch = this.workEpoch;
		return (activeTurns, nextWakeAt, fallbackActive = 0) => {
			this.sync(activeTurns, nextWakeAt, fallbackActive, { expectedEpoch });
		};
	}

	/**
	 * If a future wake timestamp is scheduled, waits until it is due (or until
	 * signaled/aborted) and returns `true`. If the timestamp has already passed,
	 * clears it and returns `false`.
	 */
	async waitUntilDue(): Promise<boolean> {
		if (this.nextWakeAt === null) return false;
		const delayMs = this.nextWakeAt - this.now();
		if (delayMs > 0) {
			await this.wait(delayMs + 100);
			return true;
		}
		this.nextWakeAt = null;
		return false;
	}

	wait(timeoutMs: number | null): Promise<void> {
		const version = this.signalVersion;
		return new Promise((resolve) => {
			if (this.signal.aborted || this.signalVersion !== version) {
				resolve();
				return;
			}
			let timer: ReturnType<typeof setTimeout> | null = null;
			const done = () => {
				if (timer !== null) clearTimeout(timer);
				this.waiters.delete(done);
				this.signal.removeEventListener("abort", done);
				resolve();
			};
			if (timeoutMs !== null) {
				timer = setTimeout(done, Math.max(0, timeoutMs));
			}
			this.waiters.add(done);
			this.signal.addEventListener("abort", done, { once: true });
		});
	}
}
