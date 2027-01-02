import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { TaskId } from "@earendil-works/pi-durable";
import { repoKey } from "../repositories.ts";
import {
	JobDoc,
	PoolSlotSignal,
	RepoDoc,
	type JobDocValue,
	type RepoDocValue,
} from "./docs.ts";
import { jobKey, resolvedJobKind } from "./job-docs.ts";
import {
	applyJobDocUpdate,
	clearPredecessors,
	type SchedulingDeps,
} from "./job-scheduling.ts";
import {
	getPoolSlots,
	getPoolWaiters,
	poolLimitFor,
	poolWaitBackstopMs,
	removePoolWaiter,
	setPoolSlots,
	setPoolWaiters,
	type ConcurrencyPool,
	type JobSchedulePolicy,
} from "./schedule.ts";
import type {
	JobRuntime,
	JobTask,
	JobTaskCheckpoint,
	JobTransition,
	JobTx,
} from "./task-types.ts";

export interface PoolSlotSignalTarget {
	taskId: TaskId;
	key: string;
}

export async function dispatchPoolSlotSignals(
	tx: JobTx,
	signals: readonly PoolSlotSignalTarget[],
): Promise<void> {
	if (signals.length === 0) return;
	await Promise.all(
		signals.map(({ taskId, key }) => tx.signal(taskId, PoolSlotSignal, key, true)),
	);
}

export async function collectLivePoolHolders(
	tx: JobTx,
	repoDoc: RepoDocValue,
	pool: ConcurrencyPool,
	selfId: number,
): Promise<number[]> {
	const liveHolders: number[] = [];
	const seen = new Set<number>();
	for (const holderId of getPoolSlots(repoDoc, pool)) {
		if (seen.has(holderId)) continue;
		seen.add(holderId);
		if (holderId === selfId) {
			liveHolders.push(holderId);
			continue;
		}
		const holder = await tx.task(holderId as TaskId);
		if (holder && holder.state.status !== "terminal") {
			liveHolders.push(holderId);
		}
	}
	return liveHolders;
}

function isLivePoolWaiter(record: Awaited<ReturnType<JobTx["task"]>>): boolean {
	return Boolean(
		record &&
			record.state.status !== "terminal" &&
			record.state.status !== "completing" &&
			!record.abortRequested,
	);
}

function waiterSignalTarget(
	record: Awaited<ReturnType<JobTx["task"]>>,
	waiterId: number,
	now: number,
): PoolSlotSignalTarget | null {
	if (!record || record.state.status !== "sleeping") return null;
	const checkpoint = record.state.checkpoint as Partial<JobTaskCheckpoint> | undefined;
	const until = record.state.until;
	if (typeof checkpoint?.poolWaitKey === "string" && (until === undefined || until > now)) {
		return {
			taskId: waiterId as TaskId,
			key: checkpoint.poolWaitKey,
		};
	}
	return null;
}

/**
 * Walks `RepoDoc.poolWaiters[pool]` in strict FIFO order, dropping dead/aborting
 * waiters, reserving freed slots in `RepoDoc.activeSlots[pool]`, and collecting
 * `PoolSlotSignal` targets to dispatch before commit.
 *
 * When `allowSelfAcquire` is true, `selfId` competes at its existing queue position
 * (or after queued waiters if it is a fresh arrival) and is enqueued if no slot
 * remains. Callers dispatch `signalsToSend` after all reads in the transaction finish.
 */
export async function promotePoolWaiters(params: {
	tx: JobTx;
	repoDoc: RepoDocValue;
	pool: ConcurrencyPool;
	limit: number;
	liveHolders: readonly number[];
	selfId: number;
	now: number;
	allowSelfAcquire: boolean;
}): Promise<{
	selfAcquired: boolean;
	queueIndex: number;
	signalsToSend: PoolSlotSignalTarget[];
}> {
	const { tx, repoDoc, pool, limit, liveHolders, selfId, now, allowSelfAcquire } = params;
	const waiters = getPoolWaiters(repoDoc, pool);
	const candidates = allowSelfAcquire ? [...waiters, selfId] : waiters;
	const signalsToSend: PoolSlotSignalTarget[] = [];
	const nextActive = [...liveHolders];
	const remainingWaiters: number[] = [];
	const seenWaiters = new Set<number>();
	let available = limit - nextActive.length;
	let selfAcquired = false;
	let queueIndex = -1;

	for (const waiterId of candidates) {
		if (seenWaiters.has(waiterId) || nextActive.includes(waiterId)) {
			continue;
		}
		seenWaiters.add(waiterId);
		if (waiterId === selfId) {
			if (!allowSelfAcquire) continue;
			if (available > 0) {
				nextActive.push(selfId);
				available -= 1;
				selfAcquired = true;
			} else {
				queueIndex = remainingWaiters.length;
				remainingWaiters.push(selfId);
			}
			continue;
		}
		if (available <= 0) {
			remainingWaiters.push(waiterId);
			continue;
		}
		const record = await tx.task(waiterId as TaskId);
		if (!isLivePoolWaiter(record)) {
			continue;
		}
		nextActive.push(waiterId);
		available -= 1;
		const target = waiterSignalTarget(record, waiterId, now);
		if (target) {
			signalsToSend.push(target);
		}
	}

	setPoolSlots(repoDoc, pool, nextActive);
	setPoolWaiters(repoDoc, pool, remainingWaiters);
	return { selfAcquired, queueIndex, signalsToSend };
}

/**
 * Prunes stale/faulted holders, pops live, non-aborting waiters in FIFO order up to
 * available pool capacity, reserves their slots in `RepoDoc.activeSlots`, and
 * dispatches all wake signals concurrently before any table write so `tx.signal`
 * never triggers `ReadAfterWrite`.
 */
export async function transferFreedPoolSlots(
	tx: JobTx,
	repoDoc: RepoDocValue,
	pools: readonly ConcurrencyPool[],
	selfId: number,
	policy: JobSchedulePolicy,
	now: number,
): Promise<void> {
	const signalsToSend: PoolSlotSignalTarget[] = [];
	for (const pool of pools) {
		const limit = poolLimitFor(pool, policy);
		const liveHolders = await collectLivePoolHolders(tx, repoDoc, pool, selfId);
		const promotion = await promotePoolWaiters({
			tx,
			repoDoc,
			pool,
			limit,
			liveHolders,
			selfId,
			now,
			allowSelfAcquire: false,
		});
		signalsToSend.push(...promotion.signalsToSend);
	}

	await dispatchPoolSlotSignals(tx, signalsToSend);
}

export async function acquireOrParkInPool(params: {
	tx: JobTx;
	runtime: JobRuntime;
	task: JobTask;
	repoDoc: RepoDocValue;
	doc: JobDocValue;
	pool: ConcurrencyPool;
	policy: JobSchedulePolicy;
	baseCheckpoint: JobTaskCheckpoint;
	markRunning: boolean;
}): Promise<{ acquired: boolean; transition: JobTransition }> {
	const { tx, runtime, task, repoDoc, doc, pool, policy, baseCheckpoint, markRunning } = params;
	const limit = poolLimitFor(pool, policy);
	const selfId = Number(task.id);
	const now = runtime.now();
	const liveHolders = await collectLivePoolHolders(tx, repoDoc, pool, selfId);
	const alreadyHeld = liveHolders.includes(selfId);

	if (alreadyHeld) {
		removePoolWaiter(repoDoc, pool, selfId);
	}
	const promotion = await promotePoolWaiters({
		tx,
		repoDoc,
		pool,
		limit,
		liveHolders,
		selfId,
		now,
		allowSelfAcquire: !alreadyHeld,
	});
	const acquired = alreadyHeld || promotion.selfAcquired;
	const { signalsToSend, queueIndex } = promotion;

	if (acquired) {
		await applyJobDocUpdate({
			tx,
			task,
			now,
			doc,
			touchUpdatedAt: true,
			...(markRunning
				? {
						mutate: (jobDoc) => {
							jobDoc.status = "running";
							jobDoc.attempt = baseCheckpoint.attempt;
						},
					}
				: {}),
			index: (jobDoc) => ({
				kind: resolvedJobKind(task.input, jobDoc.resolvedIntent),
				...(markRunning ? { status: "running", attempts: baseCheckpoint.attempt } : {}),
			}),
		});
		await dispatchPoolSlotSignals(tx, signalsToSend);
		return {
			acquired: true,
			transition: {
				status: "running",
				checkpoint: baseCheckpoint,
			},
		};
	}

	const nextSeq = (baseCheckpoint.poolWaitSeq ?? 0) + 1;
	const waitKey = `${pool}:${nextSeq}`;
	const parkedCheckpoint: JobTaskCheckpoint = {
		...baseCheckpoint,
		poolWaitSeq: nextSeq,
		poolWaitKey: waitKey,
	};
	await applyJobDocUpdate({
		tx,
		task,
		now,
		doc,
		mutate: (jobDoc) => {
			jobDoc.status = "queued";
		},
		index: (jobDoc) => ({
			kind: resolvedJobKind(task.input, jobDoc.resolvedIntent),
			status: "waiting",
		}),
	});
	await dispatchPoolSlotSignals(tx, signalsToSend);
	return {
		acquired: false,
		transition: {
			status: "sleeping",
			until: now + poolWaitBackstopMs(queueIndex),
			signals: [PoolSlotSignal.key(waitKey)],
			checkpoint: parkedCheckpoint,
		},
	};
}

export async function acquireConcurrencySlot(
	deps: SchedulingDeps,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	pool: ConcurrencyPool,
	options?: {
		markRunning?: boolean;
		resolvedIntent?: JsonValue | null;
	},
): Promise<boolean> {
	let acquired = false;
	await runtime.commit(async (tx, current) => {
		const repoDoc = await tx.doc(RepoDoc, repoKey(task.input.repo), null);
		const doc = await tx.doc(JobDoc, jobKey(task.id), null);
		if (options?.resolvedIntent !== undefined && options.resolvedIntent !== null) {
			doc.resolvedIntent = options.resolvedIntent;
		}
		const outcome = await acquireOrParkInPool({
			tx,
			runtime,
			task,
			repoDoc,
			doc,
			pool,
			policy: deps.config,
			baseCheckpoint: clearPredecessors(current.state.checkpoint),
			markRunning: options?.markRunning ?? false,
		});
		acquired = outcome.acquired;
		return outcome.transition;
	}, context);
	return acquired;
}
