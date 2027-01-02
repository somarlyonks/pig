import type { Context } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { repoKey } from "../repositories.ts";
import type { CodingHostAdapter } from "./coding-host.ts";
import {
	JobDoc,
	RepoDoc,
	type JobDocValue,
	type RepoJobIndexEntry,
} from "./docs.ts";
import {
	jobKey,
	patchRepoJobIndex,
	resolvedJobKind,
	type RepoJobIndexPatch,
} from "./job-docs.ts";
import { acquireConcurrencySlot, transferFreedPoolSlots } from "./pool-scheduling.ts";
import {
	jobScheduleForRequest,
	releaseTaskScheduling,
	type JobSchedulePolicy,
} from "./schedule.ts";
import type {
	JobRuntime,
	JobTask,
	JobTaskCheckpoint,
	JobTransition,
	JobTx,
} from "./task-types.ts";

export {
	attachIntentToRepoChain,
	resolveIntentAndChain,
	type IntentSchedulingDeps,
} from "./intent-scheduling.ts";
export {
	acquireConcurrencySlot,
	acquireOrParkInPool,
	collectLivePoolHolders,
	dispatchPoolSlotSignals,
	promotePoolWaiters,
	transferFreedPoolSlots,
	type PoolSlotSignalTarget,
} from "./pool-scheduling.ts";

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

export async function commitJobUpdate(
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	update: {
		doc?: (doc: JobDocValue) => void;
		index: RepoJobIndexPatch | ((doc: JobDocValue) => RepoJobIndexPatch);
		transition?: (current: JobTask) => JobTransition;
		policy: JobSchedulePolicy;
	},
): Promise<void> {
	await runtime.commit(async (tx, current) => {
		await applyJobDocUpdate({
			tx,
			task,
			now: runtime.now(),
			...(update.doc ? { mutate: update.doc } : {}),
			index: update.index,
		});
		const transition = update.transition ? update.transition(current) : undefined;
		if (transition?.status === "terminal") {
			const repoDoc = await tx.doc(RepoDoc, repoKey(task.input.repo), null);
			const selfId = Number(task.id);
			const releasedPools = releaseTaskScheduling(repoDoc, selfId);
			if (releasedPools.length > 0) {
				await transferFreedPoolSlots(
					tx,
					repoDoc,
					releasedPools,
					selfId,
					update.policy,
					runtime.now(),
				);
			}
		}
		return transition;
	}, context);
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

export async function waitForPredecessor(
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	policy: JobSchedulePolicy,
): Promise<boolean> {
	const state = task.state.checkpoint;
	const predecessors = pendingPredecessors(state);
	if (predecessors.length === 0) return false;
	const livePredecessors: TaskId[] = [];
	for (const predId of predecessors) {
		const previous = await runtime.getTask(predId as TaskId, context);
		if (previous && previous.state.status !== "terminal") {
			livePredecessors.push(predId as TaskId);
		}
	}
	if (livePredecessors.length === 0) return false;
	await commitJobUpdate(task, runtime, context, {
		index: { status: "waiting" },
		policy,
		transition: () => ({
			status: "waiting",
			on: livePredecessors,
			policy: "allSettled",
			checkpoint: clearPredecessors(state),
		}),
	});
	return true;
}

export async function markJobRunning(
	deps: SchedulingDeps,
	host: CodingHostAdapter,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
): Promise<boolean> {
	const initialSchedule = host.canRunCoding()
		? jobScheduleForRequest(task.input.request, {
				idempotencyKey: task.input.idempotencyKey,
				policy: deps.config,
			})
		: null;
	if (initialSchedule?.pool) {
		return acquireConcurrencySlot(
			deps,
			task,
			runtime,
			context,
			initialSchedule.pool,
			{ markRunning: true },
		);
	}
	const attempt = task.state.checkpoint.attempt;
	await commitJobUpdate(task, runtime, context, {
		doc: (doc) => {
			doc.status = "running";
			doc.attempt = attempt;
		},
		index: { status: "running", attempts: attempt },
		policy: deps.config,
	});
	return true;
}
