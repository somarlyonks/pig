import type { JsonValue } from "@earendil-works/chord/json";
import { defineDocFamily, defineSignal } from "@earendil-works/pi-durable";
import type { JobSummaryStatus } from "../jobs/read-model.ts";
import type { JobKind, JobOrigin } from "../jobs/types.ts";
import type { PromptCacheMetrics } from "./prompt-cache.ts";

/** Wakes a task parked in a concurrency pool waiter queue when a slot is transferred to it. */
export const PoolSlotSignal = defineSignal({
	name: "pig.pool.slot",
	version: 1,
	schema: { type: "boolean" as const },
});

export type DurableJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export const MAX_JOB_INDEX_ENTRIES = 100;

export interface RepoJobIndexEntry {
	[key: string]: JsonValue;
	id: string;
	kind: JobKind;
	origin: JobOrigin;
	status: JobSummaryStatus;
	attempts: number;
	maxAttempts: number;
	createdAt: number;
	summary: string;
	error: string | null;
}

export interface RepoJobIndexValue {
	[key: string]: JsonValue;
	initialized: boolean;
	entries: RepoJobIndexEntry[];
}

export interface JobDocValue {
	[key: string]: JsonValue;
	status: DurableJobStatus;
	checkpoint: JsonValue | null;
	progressCommentId: number | null;
	conversationId: number | null;
	conversationAttempt: number;
	attempt: number;
	summary: string | null;
	error: string | null;
	reply: string | null;
	/** The intent a natural-language mention resolved to, so a retry reuses it. */
	resolvedIntent: JsonValue | null;
	/** Prompt-cache usage summary for the latest agent attempt, if any. */
	cacheMetrics: PromptCacheMetrics | null;
	events: string[];
	updatedAt: number;
}

export interface DeliveryDocValue {
	[key: string]: JsonValue;
	processed: boolean;
	taskId: number | null;
	at: number;
}

export interface CommandDocValue {
	[key: string]: JsonValue;
	taskId: number;
	at: number;
}

export interface RepoDocValue {
	[key: string]: JsonValue;
	/** Serial `work` lane tail (also the legacy single-chain tail for seamless upgrades). */
	tailTaskId: number | null;
	/** Per-lane chain tails (e.g. `review:pr:42`, or future per-anchor `work:*` lanes). */
	lanes: Record<string, number>;
	/** Active task IDs holding a concurrency slot, keyed by pool name (e.g. `review`, `work`). */
	activeSlots: Record<string, number[]>;
	/** FIFO queue of task IDs waiting for a concurrency slot, keyed by pool name. */
	poolWaiters?: Record<string, number[]>;
}

/** The state of a job that has not started yet; also the shape a missing doc reads as. */
export function emptyJobDoc(): JobDocValue {
	return {
		status: "queued",
		checkpoint: null,
		progressCommentId: null,
		conversationId: null,
		conversationAttempt: 0,
		attempt: 1,
		summary: null,
		error: null,
		reply: null,
		resolvedIntent: null,
		cacheMetrics: null,
		events: [],
		updatedAt: 0,
	};
}

const CHECKPOINT_EVERY = 50;

export const JobDoc = defineDocFamily<JobDocValue, null>({
	kind: "pig.job",
	version: 1,
	scope: "session",
	family: true,
	initial: emptyJobDoc,
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= CHECKPOINT_EVERY,
});

export const DeliveryDoc = defineDocFamily<DeliveryDocValue, null>({
	kind: "pig.delivery",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ processed: false, taskId: null, at: 0 }),
	checkpointWhen: () => false,
});

export const CommandDoc = defineDocFamily<CommandDocValue, null>({
	kind: "pig.command",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ taskId: 0, at: 0 }),
	checkpointWhen: () => false,
});

export const RepoDoc = defineDocFamily<RepoDocValue, null>({
	kind: "pig.repo",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ tailTaskId: null, lanes: {}, activeSlots: {}, poolWaiters: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= CHECKPOINT_EVERY,
});

export const RepoJobIndexDoc = defineDocFamily<RepoJobIndexValue, null>({
	kind: "pig.repo.job-index",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ initialized: false, entries: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= CHECKPOINT_EVERY,
});

export function appendEvent(events: string[], message: string): string[] {
	const next = [...events, message.slice(0, 1000)];
	return next.length > 200 ? next.slice(next.length - 200) : next;
}
