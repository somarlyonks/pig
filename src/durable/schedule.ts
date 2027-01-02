import type { JobRequest } from "../jobs/types.ts";
import type { RepoDocValue } from "./docs.ts";

export const DEFAULT_MAX_CONCURRENT_REVIEWS = 5;
export const DEFAULT_MAX_CONCURRENT_WORK = 1;
export const WORK_SERIAL_LANE = "work";
/** Bounded crash-recovery deadline so a waiter wakes and prunes orphaned/faulted holders. */
export const POOL_WAIT_BACKSTOP_MS = 5 * 60_000;
/** Upper bound on per-waiter staggered crash-recovery backstop delay. */
export const MAX_POOL_WAIT_BACKSTOP_MS = 30 * 60_000;

export function poolWaitBackstopMs(queueIndex: number): number {
	const position = Math.max(0, Math.floor(queueIndex)) + 1;
	return Math.min(position * POOL_WAIT_BACKSTOP_MS, MAX_POOL_WAIT_BACKSTOP_MS);
}

export type ConcurrencyPool = "review" | "work";

export interface JobSchedule {
	/** Serial lane keys this job attaches to; jobs sharing any lane execute strictly in admission order. */
	lanes: string[];
	/** Bounded concurrency pool, or null when a single serial lane already caps concurrency to 1. */
	pool: ConcurrencyPool | null;
}

export interface JobSchedulePolicy {
	maxConcurrentReviews?: number | undefined;
	/** Reserved for future concurrent work scheduling; <= 1 keeps work on a single per-repo serial lane. */
	maxConcurrentWork?: number | undefined;
}

function resolvePositiveIntLimit(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback;
}

export function resolveMaxConcurrentReviews(value: number | undefined): number {
	return resolvePositiveIntLimit(value, DEFAULT_MAX_CONCURRENT_REVIEWS);
}

export function resolveMaxConcurrentWork(value: number | undefined): number {
	return resolvePositiveIntLimit(value, DEFAULT_MAX_CONCURRENT_WORK);
}

export function workLaneForRequest(
	request: Extract<JobRequest, { kind: "work" }>,
	idempotencyKey?: string,
	maxConcurrentWork = DEFAULT_MAX_CONCURRENT_WORK,
): string {
	if (maxConcurrentWork <= 1) return WORK_SERIAL_LANE;
	if (request.source.type === "pull_request") return `work:pr:${request.source.number}`;
	if (request.source.type === "issue") return `work:issue:${request.source.number}`;
	return idempotencyKey ? `work:generated:${idempotencyKey}` : WORK_SERIAL_LANE;
}

export function jobScheduleForRequest(
	request: JobRequest,
	options?: { idempotencyKey?: string; policy?: JobSchedulePolicy },
): JobSchedule | null {
	if (request.kind === "review") {
		return {
			lanes: [`review:pr:${request.source.number}`],
			pool: "review",
		};
	}
	if (request.kind === "work") {
		const maxWork = resolveMaxConcurrentWork(options?.policy?.maxConcurrentWork);
		const workLane = workLaneForRequest(request, options?.idempotencyKey, maxWork);
		const lanes =
			request.source.type === "pull_request"
				? [workLane, `review:pr:${request.source.number}`]
				: [workLane];
		return {
			lanes,
			pool: maxWork > 1 ? "work" : null,
		};
	}
	return null;
}

export function poolLimitFor(pool: ConcurrencyPool, policy?: JobSchedulePolicy): number {
	return pool === "review"
		? resolveMaxConcurrentReviews(policy?.maxConcurrentReviews)
		: resolveMaxConcurrentWork(policy?.maxConcurrentWork);
}

function ensureLanes(doc: RepoDocValue): Record<string, number> {
	if (!doc.lanes || typeof doc.lanes !== "object") {
		doc.lanes = {};
	}
	return doc.lanes;
}

type PoolListField = "activeSlots" | "poolWaiters";

function ensurePoolMap(doc: RepoDocValue, field: PoolListField): Record<string, number[]> {
	const existing = doc[field];
	if (!existing || typeof existing !== "object") {
		const map: Record<string, number[]> = {};
		doc[field] = map;
		return map;
	}
	return existing;
}

function isConcurrencyPool(pool: string): pool is ConcurrencyPool {
	return pool === "review" || pool === "work";
}

export function getLaneTail(doc: RepoDocValue, lane: string): number | null {
	if (lane === WORK_SERIAL_LANE) {
		return doc.tailTaskId ?? null;
	}
	const lanes = doc.lanes as Record<string, number> | undefined;
	const tail = lanes?.[lane];
	return typeof tail === "number" ? tail : null;
}

export function setLaneTail(doc: RepoDocValue, lane: string, taskId: number): void {
	if (lane === WORK_SERIAL_LANE) {
		doc.tailTaskId = taskId;
		return;
	}
	const lanes = ensureLanes(doc);
	lanes[lane] = taskId;
}

export function getLanePredecessors(
	doc: RepoDocValue,
	lanes: readonly string[],
	excludeTaskId?: number,
): number[] {
	const predecessors: number[] = [];
	for (const lane of lanes) {
		const tail = getLaneTail(doc, lane);
		if (tail !== null && tail !== excludeTaskId && !predecessors.includes(tail)) {
			predecessors.push(tail);
		}
	}
	return predecessors;
}

export function setLaneTails(
	doc: RepoDocValue,
	lanes: readonly string[],
	taskId: number,
): void {
	for (const lane of lanes) {
		setLaneTail(doc, lane, taskId);
	}
}

function arraysEqual(a: readonly unknown[], b: readonly number[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function getPoolList(doc: RepoDocValue, field: PoolListField, pool: ConcurrencyPool): number[] {
	const list = (doc[field] as Record<string, number[]> | undefined)?.[pool];
	return Array.isArray(list) ? list.filter((id) => typeof id === "number") : [];
}

function setPoolList(
	doc: RepoDocValue,
	field: PoolListField,
	pool: ConcurrencyPool,
	taskIds: number[],
): void {
	const currentRaw = (doc[field] as Record<string, number[]> | undefined)?.[pool];
	if (taskIds.length === 0) {
		if (currentRaw === undefined) return;
		delete ensurePoolMap(doc, field)[pool];
		return;
	}
	if (Array.isArray(currentRaw) && arraysEqual(currentRaw, taskIds)) {
		return;
	}
	ensurePoolMap(doc, field)[pool] = taskIds;
}

export function getPoolSlots(doc: RepoDocValue, pool: ConcurrencyPool): number[] {
	return getPoolList(doc, "activeSlots", pool);
}

export function setPoolSlots(
	doc: RepoDocValue,
	pool: ConcurrencyPool,
	taskIds: number[],
): void {
	setPoolList(doc, "activeSlots", pool, taskIds);
}

export function getPoolWaiters(doc: RepoDocValue, pool: ConcurrencyPool): number[] {
	return getPoolList(doc, "poolWaiters", pool);
}

export function setPoolWaiters(
	doc: RepoDocValue,
	pool: ConcurrencyPool,
	taskIds: number[],
): void {
	setPoolList(doc, "poolWaiters", pool, taskIds);
}

export function enqueuePoolWaiter(
	doc: RepoDocValue,
	pool: ConcurrencyPool,
	taskId: number,
): void {
	const current = getPoolWaiters(doc, pool);
	const deduped: number[] = [];
	for (const id of current) {
		if (!deduped.includes(id)) deduped.push(id);
	}
	if (!deduped.includes(taskId)) {
		deduped.push(taskId);
	}
	setPoolWaiters(doc, pool, deduped);
}

export function removePoolWaiter(
	doc: RepoDocValue,
	pool: ConcurrencyPool,
	taskId: number,
): void {
	const current = getPoolWaiters(doc, pool);
	if (current.length === 0) return;
	const next = current.filter((id) => id !== taskId);
	if (next.length !== current.length) {
		setPoolWaiters(doc, pool, next);
	}
}

function pruneTaskFromPoolMap(
	poolMap: Record<string, number[]> | undefined,
	taskId: number,
): ConcurrencyPool[] {
	if (!poolMap || typeof poolMap !== "object") return [];
	const prunedPools: ConcurrencyPool[] = [];
	for (const pool of Object.keys(poolMap)) {
		const current = poolMap[pool];
		if (!Array.isArray(current)) continue;
		const next = current.filter((id) => id !== taskId);
		if (next.length !== current.length) {
			if (isConcurrencyPool(pool)) {
				prunedPools.push(pool);
			}
			if (next.length === 0) delete poolMap[pool];
			else poolMap[pool] = next;
		}
	}
	return prunedPools;
}

export function releaseTaskScheduling(doc: RepoDocValue, taskId: number): ConcurrencyPool[] {
	const releasedPools = pruneTaskFromPoolMap(
		doc.activeSlots as Record<string, number[]> | undefined,
		taskId,
	);
	pruneTaskFromPoolMap(
		doc.poolWaiters as Record<string, number[]> | undefined,
		taskId,
	);
	const lanes = doc.lanes as Record<string, number> | undefined;
	if (lanes && typeof lanes === "object") {
		for (const lane of Object.keys(lanes)) {
			if (lanes[lane] === taskId) {
				delete lanes[lane];
			}
		}
	}
	return releasedPools;
}
