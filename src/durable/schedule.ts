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

export function resolveMaxConcurrentReviews(value: number | undefined): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1
		? value
		: DEFAULT_MAX_CONCURRENT_REVIEWS;
}

export function resolveMaxConcurrentWork(value: number | undefined): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1
		? value
		: DEFAULT_MAX_CONCURRENT_WORK;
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

function ensureActiveSlots(doc: RepoDocValue): Record<string, number[]> {
	if (!doc.activeSlots || typeof doc.activeSlots !== "object") {
		doc.activeSlots = {};
	}
	return doc.activeSlots;
}

function ensurePoolWaiters(doc: RepoDocValue): Record<string, number[]> {
	if (!doc.poolWaiters || typeof doc.poolWaiters !== "object") {
		doc.poolWaiters = {};
	}
	return doc.poolWaiters;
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

export function getPoolSlots(doc: RepoDocValue, pool: ConcurrencyPool): number[] {
	const slots = (doc.activeSlots as Record<string, number[]> | undefined)?.[pool];
	return Array.isArray(slots) ? slots.filter((id) => typeof id === "number") : [];
}

function arraysEqual(a: readonly unknown[], b: readonly number[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export function setPoolSlots(
	doc: RepoDocValue,
	pool: ConcurrencyPool,
	taskIds: number[],
): void {
	const currentRaw = (doc.activeSlots as Record<string, number[]> | undefined)?.[pool];
	if (taskIds.length === 0) {
		if (currentRaw === undefined) return;
		delete ensureActiveSlots(doc)[pool];
		return;
	}
	if (Array.isArray(currentRaw) && arraysEqual(currentRaw, taskIds)) {
		return;
	}
	ensureActiveSlots(doc)[pool] = taskIds;
}

export function getPoolWaiters(doc: RepoDocValue, pool: ConcurrencyPool): number[] {
	const waiters = (doc.poolWaiters as Record<string, number[]> | undefined)?.[pool];
	return Array.isArray(waiters) ? waiters.filter((id) => typeof id === "number") : [];
}

export function setPoolWaiters(
	doc: RepoDocValue,
	pool: ConcurrencyPool,
	taskIds: number[],
): void {
	const currentRaw = (doc.poolWaiters as Record<string, number[]> | undefined)?.[pool];
	if (taskIds.length === 0) {
		if (currentRaw === undefined) return;
		delete ensurePoolWaiters(doc)[pool];
		return;
	}
	if (Array.isArray(currentRaw) && arraysEqual(currentRaw, taskIds)) {
		return;
	}
	ensurePoolWaiters(doc)[pool] = taskIds;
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

export function releaseTaskScheduling(doc: RepoDocValue, taskId: number): ConcurrencyPool[] {
	const releasedPools: ConcurrencyPool[] = [];
	const activeSlots = doc.activeSlots as Record<string, number[]> | undefined;
	if (activeSlots && typeof activeSlots === "object") {
		for (const pool of Object.keys(activeSlots)) {
			const current = activeSlots[pool];
			if (!Array.isArray(current)) continue;
			const next = current.filter((id) => id !== taskId);
			if (next.length !== current.length) {
				if (isConcurrencyPool(pool)) {
					releasedPools.push(pool);
				}
				if (next.length === 0) delete activeSlots[pool];
				else activeSlots[pool] = next;
			}
		}
	}
	const poolWaiters = doc.poolWaiters as Record<string, number[]> | undefined;
	if (poolWaiters && typeof poolWaiters === "object") {
		for (const pool of Object.keys(poolWaiters)) {
			const current = poolWaiters[pool];
			if (!Array.isArray(current)) continue;
			const next = current.filter((id) => id !== taskId);
			if (next.length !== current.length) {
				if (next.length === 0) delete poolWaiters[pool];
				else poolWaiters[pool] = next;
			}
		}
	}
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
