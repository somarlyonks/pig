import type { Context } from "@earendil-works/chord/context";
import type { Harness, TaskId, Tx } from "@earendil-works/pi-durable";
import type { JobSummary, JobSummaryStatus } from "../jobs/context.ts";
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
import type { JobTaskInput } from "./task-types.ts";

export { emptyJobDoc };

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

export function jobIndexEntryToSummary(entry: RepoJobIndexEntry): JobSummary {
	return {
		id: entry.id,
		kind: entry.kind,
		origin: entry.origin,
		status: entry.status,
		attempts: entry.attempts,
		maxAttempts: entry.maxAttempts,
		createdAt: entry.createdAt,
		summary: entry.summary,
		error: entry.error,
	};
}

function compareDescendingTaskId(a: { id: string }, b: { id: string }): number {
	return Number(b.id) - Number(a.id);
}

function insertDescendingBounded(
	entries: RepoJobIndexEntry[],
	next: RepoJobIndexEntry,
	maxEntries: number,
): void {
	const existingIndex = entries.findIndex((item) => item.id === next.id);
	if (existingIndex >= 0) {
		entries[existingIndex] = next;
		return;
	}
	const nextId = Number(next.id);
	if (entries.length >= maxEntries) {
		const oldest = entries[entries.length - 1];
		if (oldest && nextId < Number(oldest.id)) {
			return;
		}
	}
	let insertAt = entries.findIndex((item) => Number(item.id) < nextId);
	if (insertAt < 0) insertAt = entries.length;
	entries.splice(insertAt, 0, next);
	if (entries.length > maxEntries) {
		entries.splice(maxEntries);
	}
}

export async function upsertRepoJobIndex(
	tx: Tx,
	repo: string,
	entry: RepoJobIndexEntry,
	options?: { markInitialized?: boolean },
): Promise<void> {
	const index = await tx.doc(RepoJobIndexDoc, repoKey(repo), null);
	if (options?.markInitialized) {
		index.initialized = true;
	}
	insertDescendingBounded(index.entries, entry, MAX_JOB_INDEX_ENTRIES);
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
	const id = jobKey(taskId);
	const existing = index.entries.find((item) => item.id === id);
	if (existing) {
		if (patch.kind !== undefined) existing.kind = patch.kind;
		if (patch.origin !== undefined) existing.origin = patch.origin;
		if (patch.status !== undefined) existing.status = patch.status;
		if (patch.attempts !== undefined) existing.attempts = patch.attempts;
		if (patch.maxAttempts !== undefined) existing.maxAttempts = patch.maxAttempts;
		if (patch.createdAt !== undefined) existing.createdAt = patch.createdAt;
		if (patch.summary !== undefined) existing.summary = patch.summary;
		if (patch.error !== undefined) existing.error = patch.error;
		return;
	}
	if (fallback) {
		insertDescendingBounded(
			index.entries,
			{ ...fallback(), ...patch, id },
			MAX_JOB_INDEX_ENTRIES,
		);
	}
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
	if (index.initialized) {
		return index.entries.map(toRepoJobIndexEntry);
	}
	const merged = new Map<string, RepoJobIndexEntry>();
	for (const existing of index.entries) {
		merged.set(existing.id, toRepoJobIndexEntry(existing));
	}
	for (const entry of entries) {
		const existing = merged.get(entry.id);
		if (!existing || (!isTerminalJobStatus(existing.status) && isTerminalJobStatus(entry.status))) {
			merged.set(entry.id, toRepoJobIndexEntry(entry));
		}
	}
	const sorted = [...merged.values()]
		.sort(compareDescendingTaskId)
		.slice(0, MAX_JOB_INDEX_ENTRIES);
	index.entries = sorted;
	index.initialized = true;
	return sorted;
}
