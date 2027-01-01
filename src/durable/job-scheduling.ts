import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import type { RunningTask, TaskId, TaskRuntime } from "@earendil-works/pi-durable";
import type { AppConfig } from "../config.ts";
import type { JobRequest } from "../jobs/types.ts";
import type { Logger } from "../logger.ts";
import type { RepoConfig } from "../repo-config.ts";
import { repoKey } from "../repositories.ts";
import type { CodingHostAdapter } from "./coding-host.ts";
import {
	JobDoc,
	PoolSlotSignal,
	RepoDoc,
	type JobDocValue,
	type RepoDocValue,
	type RepoJobIndexEntry,
} from "./docs.ts";
import { resolveIntentForJob } from "./intent-step.ts";
import {
	jobKey,
	patchRepoJobIndex,
	resolvedJobKind,
	type RepoJobIndexPatch,
} from "./job-docs.ts";
import { attachRepoChain } from "./repo-chain.ts";
import {
	enqueuePoolWaiter,
	getPoolSlots,
	getPoolWaiters,
	jobScheduleForRequest,
	poolLimitFor,
	poolWaitBackstopMs,
	releaseTaskScheduling,
	removePoolWaiter,
	setPoolSlots,
	setPoolWaiters,
	type ConcurrencyPool,
	type JobSchedule,
	type JobSchedulePolicy,
} from "./schedule.ts";
import type { JobTaskCheckpoint, JobTaskInput, JobTaskResult } from "./task-types.ts";

export type JobTask = RunningTask<JobTaskInput, JobTaskCheckpoint, JobTaskResult>;
export type JobRuntime = TaskRuntime<JobTaskInput, JobTaskCheckpoint, JobTaskResult, object>;
export type JobTx = Parameters<Parameters<JobRuntime["commit"]>[0]>[0];
export type JobTransition = Awaited<ReturnType<Parameters<JobRuntime["commit"]>[0]>>;

export interface SchedulingDeps {
	config: JobSchedulePolicy;
}

export interface IntentSchedulingDeps {
	config: AppConfig;
	models: Models;
	logger: Logger;
	decisionFetch?: typeof globalThis.fetch;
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

async function persistResolvedIntent(
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	resolvedIntent: JsonValue,
	policy: JobSchedulePolicy,
): Promise<void> {
	await commitJobUpdate(task, runtime, context, {
		doc: (doc) => {
			doc.resolvedIntent = resolvedIntent;
		},
		index: (doc) => ({ kind: resolvedJobKind(task.input, doc.resolvedIntent) }),
		policy,
	});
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
): { taskId: TaskId; key: string } | null {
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
	signalsToSend: Array<{ taskId: TaskId; key: string }>;
}> {
	const { tx, repoDoc, pool, limit, liveHolders, selfId, now, allowSelfAcquire } = params;
	const waiters = getPoolWaiters(repoDoc, pool);
	const signalsToSend: Array<{ taskId: TaskId; key: string }> = [];
	const nextActive = [...liveHolders];
	let available = limit - nextActive.length;
	let selfAcquired = false;

	if (available <= 0 || waiters.length === 0) {
		if (allowSelfAcquire) {
			if (available > 0) {
				nextActive.push(selfId);
				selfAcquired = true;
			}
			setPoolSlots(repoDoc, pool, nextActive);
			if (!selfAcquired) {
				enqueuePoolWaiter(repoDoc, pool, selfId);
				return {
					selfAcquired: false,
					queueIndex: getPoolWaiters(repoDoc, pool).indexOf(selfId),
					signalsToSend,
				};
			}
			return { selfAcquired: true, queueIndex: -1, signalsToSend };
		}
		setPoolSlots(repoDoc, pool, nextActive);
		return { selfAcquired: false, queueIndex: -1, signalsToSend };
	}

	const remainingWaiters: number[] = [];
	const seenWaiters = new Set<number>();

	for (const waiterId of waiters) {
		if (seenWaiters.has(waiterId) || nextActive.includes(waiterId)) {
			continue;
		}
		seenWaiters.add(waiterId);
		if (waiterId === selfId) {
			if (!allowSelfAcquire) {
				continue;
			}
			if (available > 0) {
				nextActive.push(selfId);
				available -= 1;
				selfAcquired = true;
			} else {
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

	if (allowSelfAcquire && !selfAcquired) {
		if (available > 0) {
			nextActive.push(selfId);
			available -= 1;
			selfAcquired = true;
		} else if (!seenWaiters.has(selfId)) {
			remainingWaiters.push(selfId);
		}
	}

	setPoolSlots(repoDoc, pool, nextActive);
	setPoolWaiters(repoDoc, pool, remainingWaiters);
	const queueIndex = allowSelfAcquire && !selfAcquired ? remainingWaiters.indexOf(selfId) : -1;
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
	const signalsToSend: Array<{ taskId: TaskId; key: string }> = [];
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

	if (signalsToSend.length > 0) {
		await Promise.all(
			signalsToSend.map(({ taskId, key }) => tx.signal(taskId, PoolSlotSignal, key, true)),
		);
	}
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
		if (signalsToSend.length > 0) {
			await Promise.all(
				signalsToSend.map(({ taskId, key }) => tx.signal(taskId, PoolSlotSignal, key, true)),
			);
		}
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
	if (signalsToSend.length > 0) {
		await Promise.all(
			signalsToSend.map(({ taskId, key }) => tx.signal(taskId, PoolSlotSignal, key, true)),
		);
	}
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

export async function attachIntentToRepoChain(
	deps: SchedulingDeps,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	schedule: JobSchedule,
	resolvedNow: JsonValue | null,
): Promise<boolean> {
	let waited = false;
	await runtime.commit(async (tx, current) => {
		// The chain tail is keyed by the repository, so an intent recorded
		// under an older spelling of the name has to attach to the same lane
		// as jobs admitted after the key became canonical.
		const attachment = await attachRepoChain(tx, task.input.repo, schedule.lanes, task.id, {
			checkPredecessor: true,
		});
		const doc = await tx.doc(JobDoc, jobKey(task.id), null);
		if (resolvedNow !== null) {
			doc.resolvedIntent = resolvedNow;
		}
		const now = runtime.now();
		const nextCheckpoint: JobTaskCheckpoint = {
			...clearPredecessors(current.state.checkpoint),
			chained: true,
		};

		if (attachment.waited) {
			waited = true;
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
			return {
				status: "waiting",
				on: [...attachment.previousTaskIds],
				policy: "allSettled",
				checkpoint: nextCheckpoint,
			};
		}

		if (schedule.pool) {
			const outcome = await acquireOrParkInPool({
				tx,
				runtime,
				task,
				repoDoc: attachment.repoDoc,
				doc,
				pool: schedule.pool,
				policy: deps.config,
				baseCheckpoint: nextCheckpoint,
				markRunning: false,
			});
			waited = !outcome.acquired;
			return outcome.transition;
		}

		await applyJobDocUpdate({
			tx,
			task,
			now,
			doc,
			touchUpdatedAt: true,
			index: (jobDoc) => ({ kind: resolvedJobKind(task.input, jobDoc.resolvedIntent) }),
		});
		return {
			status: "running",
			checkpoint: nextCheckpoint,
		};
	}, context);
	return waited;
}

export async function resolveIntentAndChain(
	deps: IntentSchedulingDeps,
	host: CodingHostAdapter,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	authorized: { repoConfig: RepoConfig },
	jobDoc: JobDocValue,
): Promise<{ request: JobRequest; waited: boolean }> {
	const requested = task.input.request;
	if (requested.kind !== "intent") {
		return { request: requested, waited: false };
	}
	const resolution = await resolveIntentForJob({
		models: deps.models,
		logger: deps.logger,
		repoConfig: authorized.repoConfig,
		fallbackModel: deps.config.model ?? null,
		fallbackThinking: deps.config.thinking ?? null,
		decisionModel: deps.config.decisionModel,
		modelGateway: deps.config.modelGateway,
		...(deps.decisionFetch ? { decisionFetch: deps.decisionFetch } : {}),
		signal: runtime.signal,
		appSlug: deps.config.appSlug,
		repo: task.input.repo,
		request: requested,
		checkpoint: jobDoc.resolvedIntent,
		now: () => runtime.now(),
	});
	const request = resolution.request;
	const resolvedNow = resolution.resolved
		? (resolution.resolved as unknown as JsonValue)
		: null;
	if ((request.kind === "work" || request.kind === "review") && host.canRunCoding()) {
		const schedule = jobScheduleForRequest(request, {
			idempotencyKey: task.input.idempotencyKey,
			policy: deps.config,
		});
		if (schedule && !task.state.checkpoint.chained) {
			const waited = await attachIntentToRepoChain(
				deps,
				task,
				runtime,
				context,
				schedule,
				resolvedNow,
			);
			return { request, waited };
		}
		if (schedule?.pool) {
			const acquired = await acquireConcurrencySlot(
				deps,
				task,
				runtime,
				context,
				schedule.pool,
				{ resolvedIntent: resolvedNow },
			);
			return { request, waited: !acquired };
		}
	}
	if (resolvedNow !== null) {
		await persistResolvedIntent(task, runtime, context, resolvedNow, deps.config);
	}
	return { request, waited: false };
}
