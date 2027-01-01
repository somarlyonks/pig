import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, TaskId, TaskRecord } from "@earendil-works/pi-durable";
import type { CancelScope } from "../jobs/context.ts";
import type {
	JobDetail,
	JobSummary,
	JobSummaryStatus,
} from "../jobs/read-model.ts";
import type { JobRequest } from "../jobs/types.ts";
import { asRecord } from "../json.ts";
import { repoKey } from "../repositories.ts";
import { commandDocKey } from "./admission.ts";
import {
	CommandDoc,
	JobDoc,
	MAX_JOB_INDEX_ENTRIES,
	PoolSlotSignal,
	RepoJobIndexDoc,
	type RepoJobIndexEntry,
} from "./docs.ts";
import {
	backfillRepoJobIndex,
	isTerminalJobStatus,
	jobIndexEntryToSummary,
	patchRepoJobIndex,
	readJobDoc,
	resolvedJobKind,
	toRepoJobIndexEntry,
	type RepoJobIndexPatch,
} from "./job-docs.ts";
import type { JobTaskCheckpoint, JobTaskInput } from "./task-types.ts";

function taskInput(record: TaskRecord<unknown, unknown, unknown>): JobTaskInput {
	return record.input as JobTaskInput;
}

function statusFromRecord(record: TaskRecord<unknown, unknown, unknown>): JobSummaryStatus {
	switch (record.state.status) {
		case "terminal":
			switch (record.state.outcome.status) {
				case "completed":
					return "succeeded";
				case "aborted":
					return "cancelled";
				case "failed":
				case "faulted":
				case "orphaned":
					return "failed";
			}
		case "running":
		case "completing":
			return "running";
		case "waiting":
			return "waiting";
		case "sleeping": {
			if (record.state.signals?.some((signal) => signal.signal === PoolSlotSignal.name)) {
				return "waiting";
			}
			const checkpoint = record.state.checkpoint as Partial<JobTaskCheckpoint> | undefined;
			if (typeof checkpoint?.poolWaitKey === "string") {
				return "waiting";
			}
			return "sleeping";
		}
		case "pending":
		default:
			return "queued";
	}
}

function taskAttempt(
	record: TaskRecord<unknown, unknown, unknown>,
	docAttempt: number | undefined,
): number {
	if (typeof docAttempt === "number" && docAttempt > 0) return docAttempt;
	if (record.state.status !== "terminal" && record.state.status !== "completing") {
		const checkpoint = record.state.checkpoint as Partial<JobTaskCheckpoint> | undefined;
		if (typeof checkpoint?.attempt === "number") return checkpoint.attempt;
	}
	return 1;
}

function taskSummary(record: TaskRecord<unknown, unknown, unknown>): string {
	if (record.state.status === "terminal" && record.state.outcome.status === "completed") {
		const result = record.state.outcome.result as { summary?: unknown } | undefined;
		if (typeof result?.summary === "string") return result.summary;
	}
	return "";
}

function taskError(record: TaskRecord<unknown, unknown, unknown>): string | null {
	if (
		record.state.status === "terminal" &&
		(record.state.outcome.status === "failed" || record.state.outcome.status === "faulted")
	) {
		return record.state.outcome.error.message;
	}
	return null;
}

function toSummary(
	record: TaskRecord<unknown, unknown, unknown>,
	doc: { summary: string | null; error: string | null; attempt: number; resolvedIntent?: unknown } | undefined,
): JobSummary {
	const input = taskInput(record);
	return {
		id: String(record.id),
		kind: resolvedJobKind(input, doc?.resolvedIntent),
		origin: input.request.origin,
		status: statusFromRecord(record),
		attempts: taskAttempt(record, doc?.attempt),
		maxAttempts: input.maxAttempts,
		createdAt: input.createdAt,
		summary: doc?.summary ?? taskSummary(record),
		error: doc?.error ?? taskError(record),
	};
}

/**
 * A record's repository compared by key. A record that carries no repository
 * matches nothing, so one malformed record cannot break a whole listing.
 */
function repoMatches(recorded: unknown, key: string): boolean {
	return typeof recorded === "string" && repoKey(recorded) === key;
}

async function backfillJobsForRepo(
	harness: Harness,
	taskName: string,
	key: string,
): Promise<RepoJobIndexEntry[]> {
	const page = await harness.commit(
		(tx) => tx.scanTasks({ kind: taskName, order: "descending" }, 300),
		BACKGROUND_CONTEXT,
	);
	const backfilled: RepoJobIndexEntry[] = [];
	for (const record of page.items) {
		const input = taskInput(record);
		if (!repoMatches(input.repo, key)) continue;
		const doc = await readJobDoc(harness, record.id, BACKGROUND_CONTEXT);
		backfilled.push(toRepoJobIndexEntry(toSummary(record, doc)));
		if (backfilled.length >= MAX_JOB_INDEX_ENTRIES) break;
	}
	return harness.commit(
		(tx) => backfillRepoJobIndex(tx, key, backfilled),
		BACKGROUND_CONTEXT,
	);
}

type IndexRepair = {
	taskId: TaskId;
	patch: RepoJobIndexPatch;
};

async function loadLiveTaskRecords(
	harness: Harness,
	taskName: string,
): Promise<Map<string, TaskRecord<unknown, unknown, unknown>>> {
	const inspection = await harness.inspect(BACKGROUND_CONTEXT);
	const liveRecords = new Map<string, TaskRecord<unknown, unknown, unknown>>();
	for (const item of inspection.tasks) {
		if (item.record.kind === taskName) {
			liveRecords.set(String(item.record.id), item.record);
		}
	}
	return liveRecords;
}

async function reconcileIndexedEntries(
	harness: Harness,
	taskName: string,
	slice: readonly RepoJobIndexEntry[],
	liveRecords: ReadonlyMap<string, TaskRecord<unknown, unknown, unknown>>,
): Promise<{ jobs: JobSummary[]; repairs: IndexRepair[] }> {
	const jobs: JobSummary[] = [];
	const repairs: IndexRepair[] = [];
	for (const entry of slice) {
		if (isTerminalJobStatus(entry.status)) {
			jobs.push(jobIndexEntryToSummary(entry));
			continue;
		}
		const taskId = Number(entry.id) as TaskId;
		const record =
			liveRecords.get(entry.id) ?? (await harness.getTask(taskId, BACKGROUND_CONTEXT));
		if (!record || record.kind !== taskName) {
			jobs.push(jobIndexEntryToSummary(entry));
			continue;
		}
		const status = statusFromRecord(record);
		const summary = entry.summary || taskSummary(record);
		const error = entry.error ?? taskError(record);
		const attempts = taskAttempt(record, entry.attempts);
		jobs.push({
			...jobIndexEntryToSummary(entry),
			status,
			attempts,
			summary,
			error,
		});
		if (record.state.status === "terminal") {
			repairs.push({
				taskId,
				patch: { status, attempts, summary, error },
			});
		}
	}
	return { jobs, repairs };
}

async function mergeUnindexedLiveJobs(
	harness: Harness,
	key: string,
	liveRecords: ReadonlyMap<string, TaskRecord<unknown, unknown, unknown>>,
	seenIds: ReadonlySet<string>,
	oldestSliceId: number | null,
	limit: number,
	jobs: JobSummary[],
): Promise<JobSummary[]> {
	const unindexed: JobSummary[] = [];
	for (const [id, record] of liveRecords) {
		if (seenIds.has(id)) continue;
		if (oldestSliceId !== null && Number(id) < oldestSliceId) continue;
		const input = taskInput(record);
		if (!repoMatches(input.repo, key)) continue;
		const doc = await readJobDoc(harness, record.id, BACKGROUND_CONTEXT);
		unindexed.push(toSummary(record, doc));
	}
	if (unindexed.length === 0) return jobs;
	return [...jobs, ...unindexed]
		.sort((a, b) => Number(b.id) - Number(a.id))
		.slice(0, limit);
}

async function commitIndexRepairs(
	harness: Harness,
	key: string,
	repairs: readonly IndexRepair[],
): Promise<void> {
	if (repairs.length === 0) return;
	await harness.commit(async (tx) => {
		for (const repair of repairs) {
			await patchRepoJobIndex(tx, key, repair.taskId, repair.patch);
		}
		return undefined;
	}, BACKGROUND_CONTEXT);
}

export async function listJobsForRepo(
	harness: Harness,
	taskName: string,
	repo: string,
	limit: number,
): Promise<JobSummary[]> {
	if (limit <= 0) return [];
	const key = repoKey(repo);
	const index = await harness.snapshot(RepoJobIndexDoc, key, BACKGROUND_CONTEXT);
	if (!index || !index.initialized) {
		const entries = await backfillJobsForRepo(harness, taskName, key);
		return entries.slice(0, limit).map(jobIndexEntryToSummary);
	}
	const slice = index.entries.slice(0, limit);
	const hasLiveEntries = slice.some((entry) => !isTerminalJobStatus(entry.status));
	if (!hasLiveEntries && index.entries.length >= limit) {
		return slice.map(jobIndexEntryToSummary);
	}

	const liveRecords = await loadLiveTaskRecords(harness, taskName);
	const { jobs: reconciled, repairs } = await reconcileIndexedEntries(
		harness,
		taskName,
		slice,
		liveRecords,
	);
	const seenIds = new Set(index.entries.map((entry) => entry.id));
	const oldestSliceId =
		slice.length >= limit && slice.length > 0 ? Number(slice[slice.length - 1]!.id) : null;
	const jobs = await mergeUnindexedLiveJobs(
		harness,
		key,
		liveRecords,
		seenIds,
		oldestSliceId,
		limit,
		reconciled,
	);
	await commitIndexRepairs(harness, key, repairs);
	return jobs;
}

function taskResult(
	record: TaskRecord<unknown, unknown, unknown>,
): Record<string, unknown> {
	if (record.state.status !== "terminal") return {};
	if (record.state.outcome.status !== "completed") return {};
	const result = record.state.outcome.result as { result?: unknown } | null | undefined;
	return typeof result?.result === "object" && result.result !== null
		? (result.result as Record<string, unknown>)
		: {};
}

export async function getJobDetail(
	harness: Harness,
	taskName: string,
	id: string,
	repo?: string,
): Promise<JobDetail | null> {
	const taskId = Number(id);
	if (!Number.isInteger(taskId) || taskId <= 0) return null;
	const record = await harness.getTask(taskId as TaskId, BACKGROUND_CONTEXT);
	if (!record || record.kind !== taskName) return null;
	const input = taskInput(record);
	if (repo !== undefined && !repoMatches(input.repo, repoKey(repo))) return null;
	const doc = await harness.snapshot(JobDoc, String(record.id), BACKGROUND_CONTEXT);
	return {
		job: toSummary(record, doc),
		repo: input.repo,
		request: input.request as JobRequest,
		events: doc?.events ?? [],
		progressCommentId: doc?.progressCommentId ?? null,
		reply: doc?.reply ?? null,
		result: taskResult(record),
		...(doc?.cacheMetrics ? { cacheMetrics: doc.cacheMetrics } : {}),
	};
}

export async function findJobByCommandKey(
	harness: Harness,
	taskName: string,
	idempotencyKey: string,
): Promise<JobDetail | null> {
	// A host that cannot run the command admits a notice under a derived key.
	// Both must be found, or a dispatch whose outcome was downgraded looks lost.
	for (const key of [idempotencyKey, `${idempotencyKey}:unsupported`]) {
		const command = await harness.snapshot(
			CommandDoc,
			commandDocKey(key),
			BACKGROUND_CONTEXT,
		);
		if (!command || command.taskId === 0) continue;
		const detail = await getJobDetail(harness, taskName, String(command.taskId));
		if (detail) return detail;
	}
	return null;
}

async function matchesCancelScope(
	harness: Harness,
	record: TaskRecord<unknown, unknown, unknown>,
	input: JobTaskInput,
	scope: CancelScope | undefined,
): Promise<boolean> {
	if (!scope || scope.type === "repository") return true;
	const source = input.request.source;
	if (source.type === "issue" || source.type === "pull_request") {
		return source.type === scope.type && source.number === scope.number;
	}
	if (source.type === "generated" && scope.type === "issue") {
		const doc = await harness.snapshot(JobDoc, String(record.id), BACKGROUND_CONTEXT);
		const checkpoint = asRecord(doc?.checkpoint);
		return checkpoint?.anchorNumber === scope.number;
	}
	return false;
}

type AbortTarget = {
	id: TaskId;
	wasRunning: boolean;
};

async function selectCancelTargets(
	harness: Harness,
	taskName: string,
	key: string,
	exceptTaskId: TaskId,
	scope: CancelScope | undefined,
): Promise<AbortTarget[]> {
	const inspection = await harness.inspect(BACKGROUND_CONTEXT);
	const targets: AbortTarget[] = [];
	for (const item of inspection.tasks) {
		const record = item.record;
		if (record.kind !== taskName) continue;
		const input = taskInput(record);
		if (!repoMatches(input.repo, key) || record.id === exceptTaskId) continue;
		if (record.state.status === "terminal" || record.state.status === "completing") {
			continue;
		}
		if (!(await matchesCancelScope(harness, record, input, scope))) {
			continue;
		}
		targets.push({
			id: record.id,
			wasRunning: record.state.status === "running",
		});
	}
	return targets;
}

function tallyAbortResults(
	targets: readonly AbortTarget[],
	results: readonly PromiseSettledResult<unknown>[],
): { cancelled: number; running: number } {
	let firstError: unknown;
	let hasError = false;
	let cancelled = 0;
	let running = 0;
	for (let i = 0; i < results.length; i++) {
		const settled = results[i];
		const target = targets[i];
		if (!settled || !target) continue;
		if (settled.status === "rejected") {
			if (!hasError) {
				firstError = settled.reason;
				hasError = true;
			}
			continue;
		}
		if (settled.value === "marked") {
			cancelled += 1;
			if (target.wasRunning) running += 1;
		}
	}
	if (hasError) {
		throw firstError;
	}
	return { cancelled, running };
}

export async function cancelJobsForRepo(
	harness: Harness,
	taskName: string,
	repo: string,
	exceptTaskId: TaskId,
	scope?: CancelScope,
): Promise<{ cancelled: number; running: number }> {
	const targets = await selectCancelTargets(harness, taskName, repoKey(repo), exceptTaskId, scope);
	if (targets.length === 0) {
		return { cancelled: 0, running: 0 };
	}

	const results = await Promise.allSettled(
		targets.map((target) => harness.abortTask(target.id, BACKGROUND_CONTEXT)),
	);
	return tallyAbortResults(targets, results);
}

export async function countActiveJobs(harness: Harness, taskName: string): Promise<number> {
	const inspection = await harness.inspect(BACKGROUND_CONTEXT);
	return inspection.tasks.filter((item) => item.record.kind === taskName).length;
}
