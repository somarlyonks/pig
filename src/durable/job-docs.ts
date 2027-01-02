import type { Context } from "@earendil-works/chord/context";
import type { Harness, TaskId, Tx } from "@earendil-works/pi-durable";
import type { JobSummary, JobSummaryStatus } from "../jobs/read-model.ts";
import type { JobKind, JobOrigin } from "../jobs/types.ts";
import { repoKey } from "../repositories.ts";
import {
	JobDoc,
	MAX_JOB_INDEX_ENTRIES,
	RepoJobIndexDoc,
	emptyJobDoc,
	type JobDocValue,
	type RepoJobIndexEntry,
} from "./docs.ts";
import {
	backfillBoundedIndex,
	patchBoundedIndex,
	upsertBoundedIndex,
} from "./summary-index.ts";
import type { JobSchedulePolicy } from "./schedule.ts";
import type {
	JobRuntime,
	JobTask,
	JobTaskCheckpoint,
	JobTaskInput,
	JobTx,
} from "./task-types.ts";

export function jobKey(taskId: TaskId): string {
	return String(taskId);
}

export async function readJobDoc(
	harness: Harness,
	taskId: TaskId,
	context: Context,
): Promise<JobDocValue> {
	const value = await harness.snapshot(JobDoc, jobKey(taskId), context);
	return value ? { ...emptyJobDoc(), ...value } : emptyJobDoc();
}

export async function mutateJobDoc(
	taskId: TaskId,
	runtime: JobRuntime,
	context: Context,
	mutate: (doc: JobDocValue) => void,
): Promise<void> {
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(JobDoc, jobKey(taskId), null);
		mutate(doc);
		doc.updatedAt = runtime.now();
		return undefined;
	}, context);
}

export function resolvedJobKind(
	input: Pick<JobTaskInput, "request">,
	resolvedIntent: unknown,
): JobKind {
	const intent = resolvedIntent as { kind?: unknown } | null | undefined;
	switch (intent?.kind) {
		case "work":
		case "review":
			return intent.kind;
		case "cancel":
		case "help":
		case "reply":
			return "control";
		default:
			return input.request.kind as JobKind;
	}
}

export function toRepoJobIndexEntry(summary: JobSummary): RepoJobIndexEntry {
	return {
		id: summary.id,
		kind: summary.kind,
		origin: summary.origin,
		status: summary.status,
		attempts: summary.attempts,
		maxAttempts: summary.maxAttempts,
		createdAt: summary.createdAt,
		summary: summary.summary,
		error: summary.error,
	};
}

export const jobIndexEntryToSummary: (entry: RepoJobIndexEntry) => JobSummary =
	toRepoJobIndexEntry;

export async function upsertRepoJobIndex(
	tx: Tx,
	repo: string,
	entry: RepoJobIndexEntry,
	options?: { markInitialized?: boolean },
): Promise<void> {
	const index = await tx.doc(RepoJobIndexDoc, repoKey(repo), null);
	upsertBoundedIndex(index, entry, MAX_JOB_INDEX_ENTRIES, toRepoJobIndexEntry, options);
}

export interface RepoJobIndexPatch {
	kind?: JobKind;
	origin?: JobOrigin;
	status?: JobSummaryStatus;
	attempts?: number;
	maxAttempts?: number;
	createdAt?: number;
	summary?: string;
	error?: string | null;
}

export async function patchRepoJobIndex(
	tx: Tx,
	repo: string,
	taskId: TaskId,
	patch: RepoJobIndexPatch,
	fallback?: () => RepoJobIndexEntry,
): Promise<void> {
	const index = await tx.doc(RepoJobIndexDoc, repoKey(repo), null);
	patchBoundedIndex(
		index,
		jobKey(taskId),
		patch,
		MAX_JOB_INDEX_ENTRIES,
		toRepoJobIndexEntry,
		fallback,
	);
}

export function isTerminalJobStatus(status: JobSummaryStatus): boolean {
	return status === "succeeded" || status === "failed" || status === "cancelled";
}

export async function backfillRepoJobIndex(
	tx: Tx,
	repo: string,
	entries: readonly RepoJobIndexEntry[],
): Promise<RepoJobIndexEntry[]> {
	const index = await tx.doc(RepoJobIndexDoc, repoKey(repo), null);
	return backfillBoundedIndex(
		index,
		entries,
		MAX_JOB_INDEX_ENTRIES,
		toRepoJobIndexEntry,
		isTerminalJobStatus,
	);
}

export interface SchedulingDeps {
	config: JobSchedulePolicy;
}

export function fallbackIndexEntry(
	task: JobTask,
	doc: Pick<JobDocValue, "attempt" | "summary" | "error" | "resolvedIntent">,
): RepoJobIndexEntry {
	return {
		id: jobKey(task.id),
		kind: resolvedJobKind(task.input, doc.resolvedIntent),
		origin: task.input.request.origin,
		status: "queued",
		attempts: doc.attempt > 0 ? doc.attempt : task.state.checkpoint.attempt,
		maxAttempts: task.input.maxAttempts,
		createdAt: task.input.createdAt,
		summary: doc.summary ?? "",
		error: doc.error ?? null,
	};
}

export async function applyJobDocUpdate(params: {
	tx: JobTx;
	task: JobTask;
	now: number;
	doc?: JobDocValue;
	mutate?: (doc: JobDocValue) => void;
	touchUpdatedAt?: boolean;
	index: RepoJobIndexPatch | ((doc: JobDocValue) => RepoJobIndexPatch);
}): Promise<JobDocValue> {
	const doc = params.doc ?? (await params.tx.doc(JobDoc, jobKey(params.task.id), null));
	if (params.mutate) {
		params.mutate(doc);
		doc.updatedAt = params.now;
	} else if (params.touchUpdatedAt) {
		doc.updatedAt = params.now;
	}
	const patch = typeof params.index === "function" ? params.index(doc) : params.index;
	await patchRepoJobIndex(params.tx, params.task.input.repo, params.task.id, patch, () =>
		fallbackIndexEntry(params.task, doc),
	);
	return doc;
}

export function clearPredecessors(checkpoint: JobTaskCheckpoint): JobTaskCheckpoint {
	return {
		phase: checkpoint.phase,
		previousTaskId: null,
		attempt: checkpoint.attempt,
		...(checkpoint.chained ? { chained: true } : {}),
		...(checkpoint.poolWaitSeq !== undefined ? { poolWaitSeq: checkpoint.poolWaitSeq } : {}),
	};
}

export function pendingPredecessors(checkpoint: JobTaskCheckpoint): number[] {
	if (checkpoint.previousTaskIds && checkpoint.previousTaskIds.length > 0) {
		return checkpoint.previousTaskIds;
	}
	return checkpoint.previousTaskId !== null ? [checkpoint.previousTaskId] : [];
}
