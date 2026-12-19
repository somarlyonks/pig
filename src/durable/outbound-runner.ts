import type { RunnerBriefTransport } from "../jobs/brief.ts";
import type { RunnerCrashHooks } from "./crash-hooks.ts";
import type { RunnerBriefRequest, RunnerBriefResult } from "./runner-brief.ts";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc } from "@earendil-works/pi-durable";

export interface RunnerCall {
	id: string;
	operation: string;
	args: Record<string, unknown>;
}

/**
 * One call a runner was handed, written before the hand-off so a replacement
 * instance can tell "never dispatched" from "dispatched, answer unknown".
 */
export interface RunnerCallRecord {
	[key: string]: JsonValue;
	callId: string;
	operation: string;
	args: JsonValue;
	createdAt: number;
	deliveredAt: number | null;
}

/**
 * Pending call table so a Durable Object can have a running brief and an
 * out-of-band cancellation in flight at once without losing at-most-once
 * delivery tracking across restarts.
 */
export interface RunnerCallQueueDocValue {
	[key: string]: JsonValue;
	calls: Record<string, RunnerCallRecord>;
}

export const RunnerCallQueueDoc = defineDoc<RunnerCallQueueDocValue>({
	kind: "pig.runner-calls",
	version: 1,
	scope: "session",
	initial: () => ({
		calls: {},
	}),
	checkpointWhen: () => false,
});

/**
 * The single-slot record an older build wrote before the queue existed. Nothing
 * dispatches from it any more: a Durable Object that inherits one reports its
 * outcome once and clears it, so a lost call stays visible and an old record
 * cannot warn on every restart forever.
 */
export interface LegacyRunnerCallDocValue {
	[key: string]: JsonValue;
	callId: string;
	operation: string;
	args: JsonValue;
	createdAt: number;
	deliveredAt: number | null;
}

export const LegacyRunnerCallDoc = defineDoc<LegacyRunnerCallDocValue>({
	kind: "pig.runner-call",
	version: 1,
	scope: "session",
	initial: () => ({
		callId: "",
		operation: "",
		args: {},
		createdAt: 0,
		deliveredAt: null,
	}),
	checkpointWhen: () => false,
});

/** What a target host inherits from the single-slot record, if anything. */
export function legacyRunnerCall(
	doc: LegacyRunnerCallDocValue | null,
): { callId: string; operation: string; delivered: boolean } | null {
	if (!doc || doc.callId === "") return null;
	return {
		callId: doc.callId,
		operation: doc.operation,
		delivered: doc.deliveredAt !== null,
	};
}

export function takeNextCallForDispatch(
	doc: RunnerCallQueueDocValue | null,
): RunnerCall | null {
	if (!doc?.calls) return null;
	let oldest: RunnerCallRecord | null = null;
	for (const entry of Object.values(doc.calls)) {
		if (!entry || entry.callId === "" || entry.deliveredAt !== null) continue;
		if (!oldest || entry.createdAt < oldest.createdAt) {
			oldest = entry;
		}
	}
	if (!oldest) return null;
	return {
		id: oldest.callId,
		operation: oldest.operation,
		args: JSON.parse(JSON.stringify(oldest.args ?? {})) as Record<string, unknown>,
	};
}

export function staleQueuedCalls(
	doc: RunnerCallQueueDocValue | null,
): { callId: string; operation: string; delivered: boolean }[] {
	if (!doc?.calls) return [];
	const items: { callId: string; operation: string; delivered: boolean }[] = [];
	for (const entry of Object.values(doc.calls)) {
		if (!entry || entry.callId === "") continue;
		items.push({
			callId: entry.callId,
			operation: entry.operation,
			delivered: entry.deliveredAt !== null,
		});
	}
	return items;
}

export interface RunnerBridgeOptions {
	/** Ask PiG's storage to remember the call before it is pushed. */
	persist(call: RunnerCall): Promise<void>;
	/** Clear the slot once the call settled. */
	clear(callId: string): Promise<void>;
	/** Take a pending call for the push, marking it delivered. */
	claim(): Promise<RunnerCall | null>;
	now: () => number;
	timeoutMs?: number;
	/** Called after a new call is persisted so push transports (e.g. WebSocket) can dispatch immediately. */
	onCallPersisted?(): void;
	crashHooks?: RunnerCrashHooks;
}

const DEFAULT_TIMEOUT_MS = 180_000;

/**
 * Bridges brief calls to a runner that connects to us. Each call gets an id, is
 * persisted before hand-off, pushed over the runner's WebSocket, and settled by
 * the runner's completion request.
 */
export class RunnerBridge {
	private readonly options: RunnerBridgeOptions;
	private readonly waiters = new Map<
		string,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();
	private counter = 0;

	constructor(options: RunnerBridgeOptions) {
		this.options = options;
	}

	async call(
		operation: string,
		args: Record<string, unknown>,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<unknown> {
		this.counter += 1;
		const id = `${this.options.now().toString(36)}-${this.counter}`;
		const call: RunnerCall = { id, operation, args };
		const settled = new Promise<unknown>((resolve, reject) => {
			this.waiters.set(id, { resolve, reject });
		});
		try {
			await this.options.persist(call);
		} catch (error) {
			// A call the runner never sees must fail now, not when the wait expires.
			this.waiters.delete(id);
			throw error instanceof Error ? error : new Error(String(error));
		}
		this.options.onCallPersisted?.();
		const timeoutMs = options?.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				reject(
					new Error(
						`The runner did not answer ${operation} within ${Math.round(timeoutMs / 1000)}s.`,
					),
				);
			}, timeoutMs);
		});
		const signal = options?.signal;
		let onAbort: (() => void) | undefined;
		const aborted = signal
			? new Promise<never>((_, reject) => {
					onAbort = () => reject(new Error(`Runner call ${operation} was cancelled.`));
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				})
			: null;
		try {
			return await Promise.race(aborted ? [settled, timeout, aborted] : [settled, timeout]);
		} finally {
			if (timer) clearTimeout(timer);
			if (signal && onAbort) signal.removeEventListener("abort", onAbort);
			this.waiters.delete(id);
			await this.options.clear(id).catch(() => undefined);
		}
	}

	/** Take one pending call for the WebSocket push, stamping it delivered. */
	async claimNextCall(): Promise<RunnerCall | null> {
		const call = await this.options.claim();
		if (call) {
			await this.options.crashHooks?.afterClaimBeforeReturn?.(call);
		}
		return call;
	}

	async complete(callId: string, result: unknown, error: string | null): Promise<boolean> {
		const waiter = this.waiters.get(callId);
		if (!waiter) return false;
		this.waiters.delete(callId);
		if (error !== null) waiter.reject(new Error(error));
		else waiter.resolve(result);
		return true;
	}

	get pending(): number {
		return this.waiters.size;
	}
}

/** The same runner brief surface, carried by a WebSocket instead of inbound requests. */
export class OutboundRunnerClient implements RunnerBriefTransport {
	private readonly bridge: RunnerBridge;

	constructor(bridge: RunnerBridge) {
		this.bridge = bridge;
	}

	private async call<T>(
		operation: string,
		args: Record<string, unknown>,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<T> {
		return (await this.bridge.call(operation, args, options)) as T;
	}

	runBrief(brief: RunnerBriefRequest, signal?: AbortSignal): Promise<RunnerBriefResult> {
		let cancelled = false;
		const onAbort = () => {
			if (cancelled) return;
			cancelled = true;
			void this.cancelBrief(brief.briefId).catch(() => undefined);
		};
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		return this.call<RunnerBriefResult>(
			"run-brief",
			brief as unknown as Record<string, unknown>,
			{
				timeoutMs: Math.max(brief.timeoutMs + 30_000, 60_000),
				...(signal ? { signal } : {}),
			},
		).finally(() => {
			if (signal) signal.removeEventListener("abort", onAbort);
		});
	}

	cancelBrief(briefId: string): Promise<unknown> {
		return this.call("cancel-brief", { briefId }, { timeoutMs: 15_000 });
	}
}
