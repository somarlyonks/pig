export function resolveMaxConcurrentBriefs(explicit: number | undefined): number {
	if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1) {
		return explicit;
	}
	const raw = process.env.PIG_RUNNER_MAX_BRIEFS?.trim();
	if (raw) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isInteger(parsed) && parsed >= 1) return parsed;
	}
	return 5;
}

export class BriefSlotSemaphore {
	private active = 0;
	private readonly waiters: Array<() => void> = [];
	private readonly limit: number;

	constructor(limit: number) {
		this.limit = Math.max(1, limit);
	}

	async acquire(signal: AbortSignal): Promise<(() => void) | null> {
		if (signal.aborted) return null;
		if (this.active < this.limit) {
			this.active += 1;
			return this.makeReleaser();
		}
		return new Promise<(() => void) | null>((resolvePromise) => {
			const wake = () => {
				signal.removeEventListener("abort", onAbort);
				this.active += 1;
				resolvePromise(this.makeReleaser());
			};
			const onAbort = () => {
				const index = this.waiters.indexOf(wake);
				if (index >= 0) this.waiters.splice(index, 1);
				resolvePromise(null);
			};
			this.waiters.push(wake);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	private makeReleaser(): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.active = Math.max(0, this.active - 1);
			const next = this.waiters.shift();
			if (next) next();
		};
	}
}
