import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import {
	JobDoc,
	PoolSlotSignal,
	RepoDoc,
	RepoJobIndexDoc,
	emptyJobDoc,
	type JobDocValue,
	type RepoDocValue,
	type RepoJobIndexValue,
} from "../src/durable/docs.ts";
import {
	acquireConcurrencySlot,
	applyJobDocUpdate,
	attachIntentToRepoChain,
	clearPredecessors,
	collectLivePoolHolders,
	pendingPredecessors,
	promotePoolWaiters,
	waitForPredecessor,
} from "../src/durable/job-scheduling.ts";
import { jobKey } from "../src/durable/job-docs.ts";
import { poolWaitBackstopMs } from "../src/durable/schedule.ts";
import type {
	JobRuntime,
	JobTask,
	JobTaskCheckpoint,
	JobTaskInput,
	JobTransition,
	JobTx,
} from "../src/durable/task-types.ts";
import { repoKey } from "../src/repositories.ts";

interface FakeTaskRecord {
	id: TaskId;
	state: {
		status: string;
		until?: number;
		checkpoint?: Partial<JobTaskCheckpoint>;
	};
	abortRequested?: boolean;
}

function makeRepoDoc(): RepoDocValue {
	return { tailTaskId: null, lanes: {}, activeSlots: {} };
}

function makeRepoJobIndexDoc(): RepoJobIndexValue {
	return { initialized: false, entries: [] };
}

const EMPTY_TRIGGER = {
	commentId: 1,
	commentBody: "@pig review",
	commentAuthor: "octocat",
	reviewComment: null,
};

function makeTask(
	id: number,
	overrides?: {
		request?: JobTaskInput["request"];
		checkpoint?: Partial<JobTaskCheckpoint>;
		repo?: string;
	},
): JobTask {
	const repo = overrides?.repo ?? "acme/app";
	const request: JobTaskInput["request"] = overrides?.request ?? {
		kind: "review",
		origin: "github",
		actor: "octocat",
		auto: false,
		source: { type: "pull_request", number: 12, title: "PR 12" },
		trigger: EMPTY_TRIGGER,
		receivedAt: 1_000,
		headSha: null,
		focus: null,
	};
	const checkpoint: JobTaskCheckpoint = {
		phase: "run",
		previousTaskId: null,
		attempt: 1,
		...overrides?.checkpoint,
	};
	return {
		id: id as TaskId,
		input: {
			installationId: 7,
			repo,
			request,
			idempotencyKey: `key-${id}`,
			maxAttempts: 3,
			previousTaskId: checkpoint.previousTaskId,
			...(checkpoint.previousTaskIds ? { previousTaskIds: checkpoint.previousTaskIds } : {}),
			createdAt: 1_000,
		},
		state: {
			status: "running",
			checkpoint,
		},
	} as unknown as JobTask;
}

function createFakeStore(nowValue = 50_000) {
	const repoDocs = new Map<string, RepoDocValue>();
	const jobDocs = new Map<string, JobDocValue>();
	const indexDocs = new Map<string, RepoJobIndexValue>();
	const tasks = new Map<number, FakeTaskRecord>();
	const signals: Array<{ taskId: TaskId; key: string; value: unknown }> = [];
	const transitions: JobTransition[] = [];

	const tx = {
		async doc(def: unknown, key: string): Promise<unknown> {
			if (def === RepoDoc) {
				let doc = repoDocs.get(key);
				if (!doc) {
					doc = makeRepoDoc();
					repoDocs.set(key, doc);
				}
				return doc;
			}
			if (def === JobDoc) {
				let doc = jobDocs.get(key);
				if (!doc) {
					doc = emptyJobDoc();
					jobDocs.set(key, doc);
				}
				return doc;
			}
			if (def === RepoJobIndexDoc) {
				let doc = indexDocs.get(key);
				if (!doc) {
					doc = makeRepoJobIndexDoc();
					indexDocs.set(key, doc);
				}
				return doc;
			}
			throw new Error(`Unexpected doc definition for key ${key}`);
		},
		async task(id: TaskId): Promise<FakeTaskRecord | null> {
			return tasks.get(Number(id)) ?? null;
		},
		async signal(taskId: TaskId, _def: unknown, key: string, value: unknown): Promise<void> {
			signals.push({ taskId, key, value });
		},
	} as unknown as JobTx;

	function runtimeFor(task: JobTask): JobRuntime {
		return {
			now: () => nowValue,
			signal: new AbortController().signal,
			async getTask(id: TaskId) {
				return tasks.get(Number(id)) ?? null;
			},
			async commit(fn: (t: JobTx, current: JobTask) => Promise<JobTransition>) {
				const transition = await fn(tx, task);
				transitions.push(transition);
				return transition;
			},
		} as unknown as JobRuntime;
	}

	return {
		tx,
		repoDocs,
		jobDocs,
		indexDocs,
		tasks,
		signals,
		transitions,
		runtimeFor,
	};
}

test("pendingPredecessors and clearPredecessors handle single and multi-lane checkpoints", () => {
	assert.deepEqual(
		pendingPredecessors({ phase: "run", previousTaskId: null, attempt: 1 }),
		[],
	);
	assert.deepEqual(
		pendingPredecessors({ phase: "run", previousTaskId: 4, attempt: 1 }),
		[4],
	);
	assert.deepEqual(
		pendingPredecessors({
			phase: "run",
			previousTaskId: 4,
			previousTaskIds: [4, 7],
			attempt: 2,
		}),
		[4, 7],
	);

	const cleared = clearPredecessors({
		phase: "run",
		previousTaskId: 4,
		previousTaskIds: [4, 7],
		attempt: 2,
		chained: true,
		poolWaitSeq: 3,
		poolWaitKey: "review:3",
	});
	assert.deepEqual(cleared, {
		phase: "run",
		previousTaskId: null,
		attempt: 2,
		chained: true,
		poolWaitSeq: 3,
	});
});

test("applyJobDocUpdate centralizes JobDoc mutation, updatedAt, and RepoJobIndex fallback", async () => {
	const store = createFakeStore(77_000);
	const task = makeTask(10);

	// Without mutate or touchUpdatedAt: updatedAt stays at initial value, index still backfilled
	const initialDoc = await applyJobDocUpdate({
		tx: store.tx,
		task,
		now: 77_000,
		index: { status: "waiting" },
	});
	assert.equal(initialDoc.updatedAt, 0);
	const indexDoc = store.indexDocs.get(repoKey("acme/app"));
	assert.ok(indexDoc);
	assert.equal(indexDoc.entries.length, 1);
	assert.equal(indexDoc.entries[0]?.id, jobKey(10 as TaskId));
	assert.equal(indexDoc.entries[0]?.status, "waiting");

	// With touchUpdatedAt only: updatedAt updates
	await applyJobDocUpdate({
		tx: store.tx,
		task,
		now: 88_000,
		doc: initialDoc,
		touchUpdatedAt: true,
		index: { kind: "review" },
	});
	assert.equal(initialDoc.updatedAt, 88_000);

	// With mutate: mutates doc, updates updatedAt, and patches index
	await applyJobDocUpdate({
		tx: store.tx,
		task,
		now: 99_000,
		doc: initialDoc,
		mutate: (doc) => {
			doc.status = "running";
			doc.attempt = 2;
		},
		index: { status: "running", attempts: 2 },
	});
	assert.equal(initialDoc.status, "running");
	assert.equal(initialDoc.attempt, 2);
	assert.equal(initialDoc.updatedAt, 99_000);
	assert.equal(indexDoc.entries[0]?.status, "running");
	assert.equal(indexDoc.entries[0]?.attempts, 2);
});

test("acquireConcurrencySlot acquires when capacity is open, parks in FIFO queue when full, and wakes promoted waiters when stale holders clear", async () => {
	const store = createFakeStore(100_000);
	const repo = repoKey("acme/app");

	// 1. Open capacity: task 11 acquires immediately and marks running
	const task11 = makeTask(11);
	const acquired11 = await acquireConcurrencySlot(
		{ config: { maxConcurrentReviews: 1 } },
		task11,
		store.runtimeFor(task11),
		BACKGROUND_CONTEXT,
		"review",
		{ markRunning: true },
	);
	assert.equal(acquired11, true);
	assert.deepEqual(store.repoDocs.get(repo)?.activeSlots?.review, [11]);
	assert.equal(store.jobDocs.get(jobKey(11 as TaskId))?.status, "running");
	assert.equal(store.indexDocs.get(repo)?.entries[0]?.status, "running");

	// Register task 11 as live running
	store.tasks.set(11, { id: 11 as TaskId, state: { status: "running" } });

	// 2. Full pool: task 12 parks in FIFO queue with PoolSlotSignal and staggered backstop
	const task12 = makeTask(12);
	const acquired12 = await acquireConcurrencySlot(
		{ config: { maxConcurrentReviews: 1 } },
		task12,
		store.runtimeFor(task12),
		BACKGROUND_CONTEXT,
		"review",
		{ markRunning: true },
	);
	assert.equal(acquired12, false);
	assert.deepEqual(store.repoDocs.get(repo)?.poolWaiters?.review, [12]);
	assert.equal(store.jobDocs.get(jobKey(12 as TaskId))?.status, "queued");
	const parkedTransition = store.transitions.at(-1) as {
		status: string;
		until: number;
		signals: unknown[];
		checkpoint: JobTaskCheckpoint;
	};
	assert.equal(parkedTransition.status, "sleeping");
	assert.equal(parkedTransition.until, 100_000 + poolWaitBackstopMs(0));
	assert.deepEqual(parkedTransition.signals, [PoolSlotSignal.key("review:1")]);
	assert.equal(parkedTransition.checkpoint.poolWaitSeq, 1);
	assert.equal(parkedTransition.checkpoint.poolWaitKey, "review:1");

	// 3. Task 11 becomes terminal without releasing; task 12 is sleeping; task 13 arrives:
	//    stale holder 11 is pruned, queued waiter 12 is promoted and signaled in FIFO order, and 13 parks behind it.
	store.tasks.set(11, { id: 11 as TaskId, state: { status: "terminal" } });
	store.tasks.set(12, {
		id: 12 as TaskId,
		state: {
			status: "sleeping",
			until: 200_000,
			checkpoint: { poolWaitKey: "review:1" },
		},
	});
	const task13 = makeTask(13);
	const acquired13 = await acquireConcurrencySlot(
		{ config: { maxConcurrentReviews: 1 } },
		task13,
		store.runtimeFor(task13),
		BACKGROUND_CONTEXT,
		"review",
		{ markRunning: true },
	);
	assert.equal(acquired13, false);
	assert.deepEqual(store.repoDocs.get(repo)?.activeSlots?.review, [12]);
	assert.deepEqual(store.repoDocs.get(repo)?.poolWaiters?.review, [13]);
	assert.deepEqual(store.signals, [{ taskId: 12 as TaskId, key: "review:1", value: true }]);
});

test("collectLivePoolHolders deduplicates and retains self even before task lookup", async () => {
	const store = createFakeStore();
	const repoDoc = makeRepoDoc();
	repoDoc.activeSlots = { review: [5, 5, 6, 7] };
	store.tasks.set(6, { id: 6 as TaskId, state: { status: "terminal" } });
	store.tasks.set(7, { id: 7 as TaskId, state: { status: "running" } });

	const live = await collectLivePoolHolders(store.tx, repoDoc, "review", 5);
	assert.deepEqual(live, [5, 7]);
});

test("attachIntentToRepoChain handles immediate run, live lane predecessor wait, and pool parking", async () => {
	const store = createFakeStore(200_000);
	const repo = repoKey("acme/app");
	const intentRequest: JobTaskInput["request"] = {
		kind: "intent",
		origin: "github",
		actor: "octocat",
		source: { type: "issue", number: 42, title: "Issue 42" },
		trigger: EMPTY_TRIGGER,
		receivedAt: 1_000,
		text: "please fix this",
	};

	// 1. Empty work lane (no pool): attaches and runs immediately with resolvedIntent persisted
	const task20 = makeTask(20, { request: intentRequest });
	const waited20 = await attachIntentToRepoChain(
		{ config: { maxConcurrentReviews: 1 } },
		task20,
		store.runtimeFor(task20),
		BACKGROUND_CONTEXT,
		{ lanes: ["work"], pool: null },
		{ kind: "work" },
	);
	assert.equal(waited20, false);
	assert.equal(store.repoDocs.get(repo)?.tailTaskId, 20);
	assert.deepEqual(store.jobDocs.get(jobKey(20 as TaskId))?.resolvedIntent, { kind: "work" });
	assert.equal(store.indexDocs.get(repo)?.entries[0]?.kind, "work");
	assert.deepEqual(store.transitions.at(-1), {
		status: "running",
		checkpoint: { phase: "run", previousTaskId: null, attempt: 1, chained: true },
	});

	// 2. Second work intent behind live task 20: waits on predecessor 20 with chained: true
	store.tasks.set(20, { id: 20 as TaskId, state: { status: "running" } });
	const task21 = makeTask(21, { request: intentRequest });
	const waited21 = await attachIntentToRepoChain(
		{ config: { maxConcurrentReviews: 1 } },
		task21,
		store.runtimeFor(task21),
		BACKGROUND_CONTEXT,
		{ lanes: ["work"], pool: null },
		{ kind: "work" },
	);
	assert.equal(waited21, true);
	assert.equal(store.repoDocs.get(repo)?.tailTaskId, 21);
	assert.equal(store.jobDocs.get(jobKey(21 as TaskId))?.status, "queued");
	assert.deepEqual(store.transitions.at(-1), {
		status: "waiting",
		on: [20],
		policy: "allSettled",
		checkpoint: { phase: "run", previousTaskId: null, attempt: 1, chained: true },
	});

	// 3. Review intent on empty PR lane when review pool is full: parks in review pool with chained: true
	store.repoDocs.get(repo)!.activeSlots = { review: [30] };
	store.tasks.set(30, { id: 30 as TaskId, state: { status: "running" } });
	const task22 = makeTask(22, { request: intentRequest });
	const waited22 = await attachIntentToRepoChain(
		{ config: { maxConcurrentReviews: 1 } },
		task22,
		store.runtimeFor(task22),
		BACKGROUND_CONTEXT,
		{ lanes: ["review:pr:99"], pool: "review" },
		{ kind: "review" },
	);
	assert.equal(waited22, true);
	assert.equal(store.repoDocs.get(repo)?.lanes?.["review:pr:99"], 22);
	assert.deepEqual(store.repoDocs.get(repo)?.poolWaiters?.review, [22]);
	assert.deepEqual(store.jobDocs.get(jobKey(22 as TaskId))?.resolvedIntent, { kind: "review" });
	assert.equal(store.jobDocs.get(jobKey(22 as TaskId))?.status, "queued");
	const reviewPark = store.transitions.at(-1) as { status: string; checkpoint: JobTaskCheckpoint };
	assert.equal(reviewPark.status, "sleeping");
	assert.equal(reviewPark.checkpoint.chained, true);
	assert.equal(reviewPark.checkpoint.poolWaitKey, "review:1");
});

test("waitForPredecessor waits only when at least one predecessor is non-terminal", async () => {
	const store = createFakeStore(300_000);
	const taskNoPred = makeTask(30);
	assert.equal(
		await waitForPredecessor(taskNoPred, store.runtimeFor(taskNoPred), BACKGROUND_CONTEXT, {}),
		false,
	);

	store.tasks.set(1, { id: 1 as TaskId, state: { status: "terminal" } });
	store.tasks.set(2, { id: 2 as TaskId, state: { status: "running" } });

	const taskDonePred = makeTask(31, { checkpoint: { previousTaskId: 1 } });
	assert.equal(
		await waitForPredecessor(taskDonePred, store.runtimeFor(taskDonePred), BACKGROUND_CONTEXT, {}),
		false,
	);

	const taskMixedPred = makeTask(32, { checkpoint: { previousTaskId: 1, previousTaskIds: [1, 2] } });
	assert.equal(
		await waitForPredecessor(taskMixedPred, store.runtimeFor(taskMixedPred), BACKGROUND_CONTEXT, {}),
		true,
	);
	assert.deepEqual(store.transitions.at(-1), {
		status: "waiting",
		on: [2],
		policy: "allSettled",
		checkpoint: { phase: "run", previousTaskId: null, attempt: 1 },
	});
});

test("promotePoolWaiters preserves FIFO position, deduplicates waiters, and skips self when allowSelfAcquire is false", async () => {
	const store = createFakeStore(400_000);
	const repoDoc = makeRepoDoc();
	repoDoc.poolWaiters = { review: [10, 10, 20, 30, 20] };
	store.tasks.set(10, {
		id: 10 as TaskId,
		state: { status: "sleeping", until: 500_000, checkpoint: { poolWaitKey: "review:1" } },
	});
	store.tasks.set(30, {
		id: 30 as TaskId,
		state: { status: "sleeping", until: 500_000, checkpoint: { poolWaitKey: "review:2" } },
	});

	// Pool full: self (20) stays at its existing FIFO position (index 1) and duplicates are collapsed
	const full = await promotePoolWaiters({
		tx: store.tx,
		repoDoc,
		pool: "review",
		limit: 1,
		liveHolders: [99],
		selfId: 20,
		now: 400_000,
		allowSelfAcquire: true,
	});
	assert.equal(full.selfAcquired, false);
	assert.equal(full.queueIndex, 1);
	assert.deepEqual(full.signalsToSend, []);
	assert.deepEqual(repoDoc.poolWaiters?.review, [10, 20, 30]);

	// One slot opens: 10 is promoted first (strict FIFO), 20 moves to index 0
	const oneOpen = await promotePoolWaiters({
		tx: store.tx,
		repoDoc,
		pool: "review",
		limit: 1,
		liveHolders: [],
		selfId: 20,
		now: 400_000,
		allowSelfAcquire: true,
	});
	assert.equal(oneOpen.selfAcquired, false);
	assert.equal(oneOpen.queueIndex, 0);
	assert.deepEqual(oneOpen.signalsToSend, [{ taskId: 10 as TaskId, key: "review:1" }]);
	assert.deepEqual(repoDoc.activeSlots.review, [10]);
	assert.deepEqual(repoDoc.poolWaiters?.review, [20, 30]);

	// allowSelfAcquire: false skips self (20) and promotes 30
	const transfer = await promotePoolWaiters({
		tx: store.tx,
		repoDoc,
		pool: "review",
		limit: 1,
		liveHolders: [],
		selfId: 20,
		now: 400_000,
		allowSelfAcquire: false,
	});
	assert.equal(transfer.selfAcquired, false);
	assert.equal(transfer.queueIndex, -1);
	assert.deepEqual(transfer.signalsToSend, [{ taskId: 30 as TaskId, key: "review:2" }]);
	assert.deepEqual(repoDoc.activeSlots.review, [30]);
	assert.equal(repoDoc.poolWaiters?.review, undefined);
});
