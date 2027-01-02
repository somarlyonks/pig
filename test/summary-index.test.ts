import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createRegistry,
	defineTask,
	Harness,
	MemoryStorage,
	type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { admitWebhook } from "../src/durable/admission.ts";
import {
	JobDoc,
	MAX_JOB_INDEX_ENTRIES,
	RepoJobIndexDoc,
} from "../src/durable/docs.ts";
import {
	cancelJobsForRepo,
	getJobDetail,
	listJobsForRepo,
} from "../src/durable/inspect.ts";
import {
	backfillRepoJobIndex,
	jobKey,
	patchRepoJobIndex,
	upsertRepoJobIndex,
} from "../src/durable/job-docs.ts";
import type { JobTaskInput } from "../src/durable/task-types.ts";
import {
	backfillIlinkTurnIndex,
	IlinkTurnIndexDoc,
	MAX_ILINK_TURN_INDEX_ENTRIES,
	upsertIlinkTurnIndex,
} from "../src/ilink/docs.ts";
import { handleIlinkDoRequest } from "../src/ilink/do-http.ts";
import { ilinkDoRequest } from "../src/ilink/wire.ts";
import {
	createIlinkRuntime,
	type IlinkRuntime,
} from "../src/ilink/runtime.ts";
import type { IlinkSender } from "../src/ilink/sender.ts";
import type { Logger } from "../src/logger.ts";
import { createNoModels as noModels } from "./support/no-models.ts";

function silentLogger(): Logger {
	const logger: Logger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => logger,
	};
	return logger;
}

function issueComment(body: string, commentId: number): Record<string, unknown> {
	return {
		action: "created",
		repository: { full_name: "acme/app" },
		installation: { id: 42 },
		issue: {
			number: 7,
			title: "Index test",
			body: "Body",
			user: { login: "alice" },
		},
		comment: {
			id: commentId,
			body,
			user: { login: "alice", type: "User" },
		},
	};
}

function createIndexedProbeTask(name = "probe.job") {
	return defineTask<JobTaskInput, { phase: "run" }, { summary: string }>({
		name,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (task, runtime, context) => {
				const summary = `done:${task.input.idempotencyKey}`;
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(JobDoc, jobKey(task.id), null);
					doc.status = "succeeded";
					doc.summary = summary;
					doc.error = null;
					doc.updatedAt = runtime.now();
					await patchRepoJobIndex(tx, task.input.repo, task.id, {
						status: "succeeded",
						summary,
						error: null,
					});
					return {
						status: "terminal",
						outcome: { status: "completed", result: { summary } },
					};
				}, context);
			},
		},
		abort: async (task, runtime, context) =>
			runtime.commit(async (tx) => {
				const doc = await tx.doc(JobDoc, jobKey(task.id), null);
				doc.status = "cancelled";
				doc.error = "Cancelled by request";
				doc.updatedAt = runtime.now();
				await patchRepoJobIndex(tx, task.input.repo, task.id, {
					status: "cancelled",
					error: "Cancelled by request",
				});
				return { status: "terminal", outcome: { status: "aborted", reason: "cancelled" } };
			}, context),
	});
}

async function waitFor(
	predicate: () => Promise<boolean>,
	timeoutMs = 5_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("Timed out waiting for condition");
}

function spyHarnessReads(harness: Harness) {
	const snapshotKinds: string[] = [];
	let commitCount = 0;
	const originalSnapshot = harness.snapshot.bind(harness);
	const originalCommit = harness.commit.bind(harness);
	(harness as unknown as { snapshot: typeof harness.snapshot }).snapshot = (async (
		token: { definition?: { kind?: string } },
		...rest: unknown[]
	) => {
		snapshotKinds.push(token?.definition?.kind ?? "unknown");
		return (originalSnapshot as (...args: unknown[]) => Promise<unknown>)(token, ...rest);
	}) as typeof harness.snapshot;
	(harness as unknown as { commit: typeof harness.commit }).commit = (async (
		...args: unknown[]
	) => {
		commitCount += 1;
		return (originalCommit as (...a: unknown[]) => Promise<unknown>)(...args);
	}) as typeof harness.commit;
	return {
		snapshotKinds,
		get commitCount() {
			return commitCount;
		},
		reset() {
			snapshotKinds.length = 0;
			commitCount = 0;
		},
	};
}

test("listJobsForRepo serves 50 jobs from 1 RepoJobIndexDoc snapshot on warm and cold stores", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-job-index-"));
	const dbPath = join(dir, "jobs.sqlite");
	const task = createIndexedProbeTask();
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [task] });

	const harness = await Harness.open(
		await openNodeSqliteStorage(dbPath, { prefix: "pig_" }),
		{ models: noModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		harness.resume();
		for (let i = 1; i <= 50; i += 1) {
			const res = await admitWebhook(
				{ harness, rootId: root.id, appSlug: "pig", logger: silentLogger(), task },
				{ event: "issue_comment", deliveryId: `d-${i}`, payload: issueComment("@pig help", 1000 + i) },
			);
			assert.equal(res.status, 202);
		}
		await waitFor(async () => {
			const inspection = await harness.inspect(BACKGROUND_CONTEXT);
			return inspection.tasks.length === 0;
		});

		const spy = spyHarnessReads(harness);
		const warmJobs = await listJobsForRepo(harness, "probe.job", "acme/app", 50);
		assert.equal(warmJobs.length, 50);
		assert.deepEqual(spy.snapshotKinds, [RepoJobIndexDoc.definition.kind]);
		assert.equal(spy.commitCount, 0);
		for (let i = 1; i < warmJobs.length; i += 1) {
			assert.ok(Number(warmJobs[i - 1]!.id) > Number(warmJobs[i]!.id));
		}
		assert.equal(warmJobs[0]!.status, "succeeded");
		assert.ok(warmJobs[0]!.summary.startsWith("done:"));
		await harness.close(BACKGROUND_CONTEXT);

		// Cold reopen (evicted in-memory document cache).
		const reopened = await Harness.open(
			await openNodeSqliteStorage(dbPath, { prefix: "pig_" }),
			{ models: noModels(), registry },
			BACKGROUND_CONTEXT,
		);
		try {
			const coldSpy = spyHarnessReads(reopened);
			const coldJobs = await listJobsForRepo(reopened, "probe.job", "acme/app", 50);
			assert.deepEqual(coldJobs, warmJobs);
			assert.deepEqual(coldSpy.snapshotKinds, [RepoJobIndexDoc.definition.kind]);
			assert.equal(coldSpy.commitCount, 0);
		} finally {
			await reopened.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await harness.close(BACKGROUND_CONTEXT).catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});

test("listJobsForRepo backfills an existing unindexed store once even if a new job was admitted first", async () => {
	const storage = new MemoryStorage();
	const task = createIndexedProbeTask();
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [task] });

	const harness = await Harness.open(
		storage,
		{ models: noModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const legacyIds: TaskId[] = [];
		// Seed 10 legacy jobs directly without touching RepoJobIndexDoc.
		for (let i = 1; i <= 10; i += 1) {
			const id = await harness.commit(async (tx) => {
				const taskId = await tx.createTask(
					task,
					{
						installationId: 42,
						repo: "acme/app",
						request: {
							kind: "control",
							action: "help",
							message: null,
							origin: "github",
							actor: "alice",
							source: { type: "issue", number: 7, title: "Legacy" },
							trigger: { commentId: i, commentBody: "@pig help", commentAuthor: "alice", reviewComment: null },
							receivedAt: 1_000 + i,
						},
						idempotencyKey: `legacy:${i}`,
						maxAttempts: 1,
						previousTaskId: null,
						createdAt: 1_000 + i,
					},
					{ ownership: { kind: "conversation" }, conversationId: root.id },
				);
				const doc = await tx.doc(JobDoc, jobKey(taskId), null);
				doc.status = "queued";
				doc.updatedAt = 1_000 + i;
				return taskId;
			}, BACKGROUND_CONTEXT);
			legacyIds.push(id);
		}

		// Admit one new job before the first listJobsForRepo call.
		const admitted = await admitWebhook(
			{ harness, rootId: root.id, appSlug: "pig", logger: silentLogger(), task },
			{ event: "issue_comment", deliveryId: "new-1", payload: issueComment("@pig help", 9001) },
		);
		assert.equal(admitted.status, 202);
		const newJobId = String(admitted.body.jobId);

		// Let all 11 jobs finish.
		harness.resume();
		await waitFor(async () => (await harness.inspect(BACKGROUND_CONTEXT)).tasks.length === 0);

		// First listing must backfill all 11 jobs.
		const first = await listJobsForRepo(harness, "probe.job", "acme/app", 20);
		assert.equal(first.length, 11);
		assert.equal(first[0]!.id, newJobId);
		for (const id of legacyIds) {
			const detail = await getJobDetail(harness, "probe.job", String(id), "acme/app");
			const listed = first.find((job) => job.id === String(id));
			assert.deepEqual(listed, detail?.job);
		}

		// Second listing must hit the backfilled index in 1 snapshot read.
		const spy = spyHarnessReads(harness);
		const second = await listJobsForRepo(harness, "probe.job", "acme/app", 20);
		assert.deepEqual(second, first);
		assert.deepEqual(spy.snapshotKinds, [RepoJobIndexDoc.definition.kind]);
		assert.equal(spy.commitCount, 0);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("RepoJobIndexDoc caps entries at 100 in descending task ID order", async () => {
	const storage = new MemoryStorage();
	const task = createIndexedProbeTask();
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [task] });

	const harness = await Harness.open(
		storage,
		{ models: noModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const ids: string[] = [];
		for (let i = 1; i <= 105; i += 1) {
			const res = await admitWebhook(
				{ harness, rootId: root.id, appSlug: "pig", logger: silentLogger(), task },
				{ event: "issue_comment", deliveryId: `cap-${i}`, payload: issueComment("@pig help", 2000 + i) },
			);
			assert.equal(res.status, 202);
			ids.push(String(res.body.jobId));
		}
		const index = await harness.snapshot(RepoJobIndexDoc, "acme/app", BACKGROUND_CONTEXT);
		assert.ok(index);
		assert.equal(index.initialized, true);
		assert.equal(index.entries.length, MAX_JOB_INDEX_ENTRIES);
		assert.equal(index.entries[0]!.id, ids[104]);
		assert.equal(index.entries[99]!.id, ids[5]);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("listJobsForRepo reconciles waiting, sleeping, cancelled, and faulted jobs accurately", async () => {
	const storage = new MemoryStorage();
	const task = defineTask<JobTaskInput, { phase: "run" }, { summary: string }>({
		name: "reconcile.job",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (running, runtime, context) => {
				const body = running.input.request.trigger.commentBody ?? "";
				if (body.includes("sleep")) {
					await runtime.commit(
						() => ({
							status: "sleeping",
							until: runtime.now() + 60_000,
							checkpoint: { phase: "run" },
						}),
						context,
					);
					return;
				}
				if (body.includes("fault")) {
					throw new Error("boom fault");
				}
				await new Promise<void>((resolve) => {
					if (runtime.signal.aborted) {
						resolve();
						return;
					}
					runtime.signal.addEventListener("abort", () => resolve(), { once: true });
				});
			},
		},
		abort: async (_running, runtime, context) =>
			runtime.commit(
				() => ({ status: "terminal", outcome: { status: "aborted", reason: "cancelled" } }),
				context,
			),
	});
	const registry = createRegistry();
	registry.install({ name: "reconcile", tasks: [task] });

	const harness = await Harness.open(
		storage,
		{ models: noModels(), registry, onReport: () => {} },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const sleepRes = await admitWebhook(
			{ harness, rootId: root.id, appSlug: "pig", logger: silentLogger(), task },
			{ event: "issue_comment", deliveryId: "r-sleep", payload: issueComment("@pig sleep", 3001) },
		);
		const faultRes = await admitWebhook(
			{ harness, rootId: root.id, appSlug: "pig", logger: silentLogger(), task },
			{ event: "issue_comment", deliveryId: "r-fault", payload: issueComment("@pig fault", 3002) },
		);
		const cancelRes = await admitWebhook(
			{ harness, rootId: root.id, appSlug: "pig", logger: silentLogger(), task },
			{ event: "issue_comment", deliveryId: "r-cancel", payload: issueComment("@pig cancel-me", 3003) },
		);
		const sleepId = String(sleepRes.body.jobId);
		const faultId = String(faultRes.body.jobId);
		const cancelId = String(cancelRes.body.jobId);

		harness.resume();
		await waitFor(async () => {
			const sleepRec = await harness.getTask(Number(sleepId) as TaskId, BACKGROUND_CONTEXT);
			const faultRec = await harness.getTask(Number(faultId) as TaskId, BACKGROUND_CONTEXT);
			return sleepRec?.state.status === "sleeping" && faultRec?.state.status === "terminal";
		});

		await cancelJobsForRepo(harness, "reconcile.job", "acme/app", Number(sleepId) as TaskId);
		await waitFor(async () => {
			const cancelRec = await harness.getTask(Number(cancelId) as TaskId, BACKGROUND_CONTEXT);
			return cancelRec?.state.status === "terminal";
		});

		const listed = await listJobsForRepo(harness, "reconcile.job", "acme/app", 10);
		for (const id of [sleepId, faultId, cancelId]) {
			const detail = await getJobDetail(harness, "reconcile.job", id, "acme/app");
			const summary = listed.find((job) => job.id === id);
			assert.deepEqual(summary, detail?.job);
		}
		assert.equal(listed.find((j) => j.id === sleepId)?.status, "sleeping");
		assert.equal(listed.find((j) => j.id === faultId)?.status, "failed");
		assert.equal(listed.find((j) => j.id === cancelId)?.status, "cancelled");
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("IlinkRuntime.listTurns serves 50 turns from 1 IlinkTurnIndexDoc snapshot on warm and cold stores", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-ilink-index-"));
	const dbPath = join(dir, "ilink.sqlite");
	const sent: string[] = [];
	const sender: IlinkSender = {
		sendText: async ({ text }) => {
			sent.push(text);
		},
		setTyping: async () => {},
	};
	const createRuntime = async () =>
		createIlinkRuntime({
			storage: await openNodeSqliteStorage(dbPath, { prefix: "ilink_" }),
			models: noModels(),
			sender,
			logger: silentLogger(),
			config: {
				modelSpec: null,
				thinking: null,
				instructions: "test",
				allowedUsers: "*",
				maxTurns: 4,
				turnTimeoutMs: 10_000,
				maxDeliveryAttempts: 3,
			},
		});

	const runtime = await createRuntime();
	try {
		await runtime.setCredentials({
			botToken: "tok",
			baseUrl: "https://example.test",
			botId: "bot-1",
			ownerUserId: "user-1",
		});
		const messages = Array.from({ length: 50 }, (_, index) => ({
			messageId: `msg-${index + 1}`,
			fromUserId: "user-1",
			text: "/help",
			contextToken: "ctx-1",
			createdAt: 10_000 + index,
			kinds: ["text" as const],
		}));
		const admission = await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages,
		});
		assert.equal(admission.admitted, 50);

		await waitFor(async () => (await runtime.activeTurns()) === 0, 10_000);
		assert.equal(sent.length, 50);

		const spy = spyHarnessReads(runtime.harness);
		const warmTurns = await runtime.listTurns(50);
		assert.equal(warmTurns.length, 50);
		assert.deepEqual(spy.snapshotKinds, [IlinkTurnIndexDoc.definition.kind]);
		assert.equal(spy.commitCount, 0);
		assert.equal(warmTurns[0]!.status, "delivered");
		assert.equal(warmTurns[0]!.chunks, 1);
		assert.equal(warmTurns[0]!.delivered, 1);
		for (let i = 1; i < warmTurns.length; i += 1) {
			assert.ok(Number(warmTurns[i - 1]!.id) > Number(warmTurns[i]!.id));
		}
		await runtime.shutdown();

		// Cold reopen.
		const reopened = await createRuntime();
		try {
			const coldSpy = spyHarnessReads(reopened.harness);
			const coldTurns = await reopened.listTurns(50);
			assert.deepEqual(coldTurns, warmTurns);
			assert.deepEqual(coldSpy.snapshotKinds, [IlinkTurnIndexDoc.definition.kind]);
			assert.equal(coldSpy.commitCount, 0);
		} finally {
			await reopened.shutdown();
		}
	} finally {
		await runtime.shutdown().catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});

test("IlinkRuntime.listTurns backfills an existing unindexed store once and caps index at 100", async () => {
	const storage = new MemoryStorage();
	const sender: IlinkSender = {
		sendText: async () => {},
		setTyping: async () => {},
	};
	const runtime = await createIlinkRuntime({
		storage,
		models: noModels(),
		sender,
		logger: silentLogger(),
		config: {
			modelSpec: null,
			thinking: null,
			instructions: "test",
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 3,
		},
	});
	try {
		await runtime.setCredentials({
			botToken: "tok",
			baseUrl: "https://example.test",
			botId: "bot-1",
			ownerUserId: "user-1",
		});
		const messages = Array.from({ length: 105 }, (_, index) => ({
			messageId: `cap-msg-${index + 1}`,
			fromUserId: "user-1",
			text: "/help",
			contextToken: "ctx-1",
			createdAt: 20_000 + index,
			kinds: ["text" as const],
		}));
		await runtime.admitUpdates({ cursor: "", nextCursor: "c1", messages });
		await waitFor(async () => (await runtime.activeTurns()) === 0, 15_000);

		const index = await runtime.harness.snapshot(IlinkTurnIndexDoc, BACKGROUND_CONTEXT);
		assert.ok(index);
		assert.equal(index.entries.length, MAX_ILINK_TURN_INDEX_ENTRIES);

		// Simulate an upgraded store by resetting the index doc to uninitialized.
		await runtime.harness.commit(async (tx) => {
			const doc = await tx.doc(IlinkTurnIndexDoc);
			doc.initialized = false;
			doc.entries = [];
			return undefined;
		}, BACKGROUND_CONTEXT);

		const backfilled = await runtime.listTurns(20);
		assert.equal(backfilled.length, 20);
		assert.equal(backfilled[0]!.messageId, "cap-msg-105");
		assert.equal(backfilled[0]!.status, "delivered");

		const spy = spyHarnessReads(runtime.harness);
		const cached = await runtime.listTurns(20);
		assert.deepEqual(cached, backfilled);
		assert.deepEqual(spy.snapshotKinds, [IlinkTurnIndexDoc.definition.kind]);
		assert.equal(spy.commitCount, 0);
	} finally {
		await runtime.shutdown();
	}
});

test("GET /api/ilink/<account>/turns runs account, activeTurns, and listTurns concurrently", async () => {
	const started: string[] = [];
	let releaseAll: (() => void) | null = null;
	const gate = new Promise<void>((resolve) => {
		releaseAll = resolve;
	});
	const markStarted = (name: string) => {
		started.push(name);
		if (started.length === 3) {
			releaseAll?.();
		}
	};

	const stubRuntime = {
		account: async () => {
			markStarted("account");
			await gate;
			return {
				status: "active" as const,
				botId: "bot-1",
				ownerUserId: "owner-1",
				statusReason: null,
				cursorAt: 1,
				credentialsAt: 1,
			};
		},
		activeTurns: async () => {
			markStarted("activeTurns");
			await gate;
			return 2;
		},
		listTurns: async (limit: number) => {
			markStarted("listTurns");
			await gate;
			return [
				{
					id: "1",
					peerId: "peer-1",
					messageId: "m-1",
					messageCount: 1,
					text: `limit=${limit}`,
					status: "delivered" as const,
					attempt: 1,
					chunks: 1,
					delivered: 1,
					error: null,
					receivedAt: 100,
					updatedAt: 200,
				},
			];
		},
	} as unknown as IlinkRuntime;

	const response = await handleIlinkDoRequest(
		ilinkDoRequest("turns", { method: "GET", query: { limit: "25" } }),
		stubRuntime,
	);
	assert.equal(response.status, 200);
	assert.deepEqual(started, ["account", "activeTurns", "listTurns"]);
	const body = (await response.json()) as {
		account: { botId: string };
		activeTurns: number;
		turns: Array<{ text: string }>;
	};
	assert.equal(body.account.botId, "bot-1");
	assert.equal(body.activeTurns, 2);
	assert.equal(body.turns[0]?.text, "limit=25");
});

test("listJobsForRepo with more than limit live jobs performs 0 JobDoc snapshots", async () => {
	const storage = new MemoryStorage();
	const task = createIndexedProbeTask();
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [task] });

	const harness = await Harness.open(
		storage,
		{ models: noModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const ids: string[] = [];
		// Admit 25 queued jobs without resuming the harness so all 25 stay live.
		for (let i = 1; i <= 25; i += 1) {
			const res = await admitWebhook(
				{ harness, rootId: root.id, appSlug: "pig", logger: silentLogger(), task },
				{ event: "issue_comment", deliveryId: `live-${i}`, payload: issueComment("@pig help", 4000 + i) },
			);
			assert.equal(res.status, 202);
			ids.push(String(res.body.jobId));
		}

		const spy = spyHarnessReads(harness);
		const listed = await listJobsForRepo(harness, "probe.job", "acme/app", 10);
		assert.equal(listed.length, 10);
		assert.deepEqual(spy.snapshotKinds, [RepoJobIndexDoc.definition.kind]);
		assert.equal(spy.commitCount, 0);
		assert.equal(listed[0]!.id, ids[24]);
		assert.equal(listed[9]!.id, ids[15]);
		for (const job of listed) {
			assert.equal(job.status, "queued");
		}
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("backfillRepoJobIndex and backfillIlinkTurnIndex preserve fresher concurrent terminal entries", async () => {
	const storage = new MemoryStorage();
	const task = createIndexedProbeTask();
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [task] });

	const harness = await Harness.open(
		storage,
		{ models: noModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		// Seed uninitialized RepoJobIndexDoc with concurrent live writes:
		// - id "2" finished concurrently with status "succeeded" + summary
		// - id "3" is still non-terminal in the index (e.g. externally faulted)
		await harness.commit(async (tx) => {
			await upsertRepoJobIndex(tx, "acme/app", {
				id: "2",
				kind: "work",
				origin: "github",
				status: "succeeded",
				attempts: 1,
				maxAttempts: 3,
				createdAt: 200,
				summary: "fresh summary",
				error: null,
			});
			await upsertRepoJobIndex(tx, "acme/app", {
				id: "3",
				kind: "work",
				origin: "github",
				status: "running",
				attempts: 1,
				maxAttempts: 3,
				createdAt: 300,
				summary: "",
				error: null,
			});
			return undefined;
		}, BACKGROUND_CONTEXT);

		const mergedJobs = await harness.commit(
			(tx) =>
				backfillRepoJobIndex(tx, "acme/app", [
					{
						id: "3",
						kind: "work",
						origin: "github",
						status: "failed",
						attempts: 1,
						maxAttempts: 3,
						createdAt: 300,
						summary: "",
						error: "external fault",
					},
					{
						id: "2",
						kind: "work",
						origin: "github",
						status: "running",
						attempts: 1,
						maxAttempts: 3,
						createdAt: 200,
						summary: "",
						error: null,
					},
					{
						id: "1",
						kind: "work",
						origin: "github",
						status: "succeeded",
						attempts: 1,
						maxAttempts: 3,
						createdAt: 100,
						summary: "legacy summary",
						error: null,
					},
				]),
			BACKGROUND_CONTEXT,
		);
		assert.deepEqual(
			mergedJobs.map((entry) => entry.id),
			["3", "2", "1"],
		);
		assert.equal(mergedJobs[0]!.status, "failed");
		assert.equal(mergedJobs[0]!.error, "external fault");
		assert.equal(mergedJobs[1]!.status, "succeeded");
		assert.equal(mergedJobs[1]!.summary, "fresh summary");
		assert.equal(mergedJobs[2]!.status, "succeeded");
		assert.equal(mergedJobs[2]!.summary, "legacy summary");

		const freshCacheMetrics = {
			requests: 2,
			inputTokens: 100,
			outputTokens: 50,
			cacheReadTokens: 80,
			cacheWriteTokens: 20,
			costUsd: 0.01,
			missedRequests: 0,
			missedCostUsd: 0,
		};

		// Seed uninitialized IlinkTurnIndexDoc with concurrent live writes:
		// - id "2" finished concurrently with status "delivered" + chunks/delivered/cacheMetrics/updatedAt
		// - id "3" is still non-terminal in the index (e.g. externally aborted)
		await harness.commit(async (tx) => {
			await upsertIlinkTurnIndex(tx, {
				id: "2",
				peerId: "user-1",
				messageId: "m-2",
				messageCount: 1,
				text: "hello",
				status: "delivered",
				attempt: 1,
				chunks: 3,
				delivered: 3,
				error: null,
				cacheMetrics: freshCacheMetrics,
				receivedAt: 200,
				updatedAt: 500,
			});
			await upsertIlinkTurnIndex(tx, {
				id: "3",
				peerId: "user-1",
				messageId: "m-3",
				messageCount: 1,
				text: "cancel me",
				status: "answering",
				attempt: 1,
				chunks: 0,
				delivered: 0,
				error: null,
				cacheMetrics: null,
				receivedAt: 300,
				updatedAt: 400,
			});
			return undefined;
		}, BACKGROUND_CONTEXT);

		const mergedTurns = await harness.commit(
			(tx) =>
				backfillIlinkTurnIndex(tx, [
					{
						id: "3",
						peerId: "user-1",
						messageId: "m-3",
						messageCount: 1,
						text: "cancel me",
						status: "cancelled",
						attempt: 1,
						chunks: 0,
						delivered: 0,
						error: null,
						cacheMetrics: null,
						receivedAt: 300,
						updatedAt: 450,
					},
					{
						id: "2",
						peerId: "user-1",
						messageId: "m-2",
						messageCount: 1,
						text: "hello",
						status: "delivering",
						attempt: 1,
						chunks: 1,
						delivered: 0,
						error: null,
						cacheMetrics: null,
						receivedAt: 200,
						updatedAt: 250,
					},
					{
						id: "1",
						peerId: "user-1",
						messageId: "m-1",
						messageCount: 1,
						text: "legacy",
						status: "delivered",
						attempt: 1,
						chunks: 1,
						delivered: 1,
						error: null,
						cacheMetrics: null,
						receivedAt: 100,
						updatedAt: 150,
					},
				]),
			BACKGROUND_CONTEXT,
		);
		assert.deepEqual(
			mergedTurns.map((entry) => entry.id),
			["3", "2", "1"],
		);
		assert.equal(mergedTurns[0]!.status, "cancelled");
		assert.equal(mergedTurns[0]!.updatedAt, 450);
		assert.equal(mergedTurns[1]!.status, "delivered");
		assert.equal(mergedTurns[1]!.chunks, 3);
		assert.equal(mergedTurns[1]!.delivered, 3);
		assert.deepEqual(mergedTurns[1]!.cacheMetrics, freshCacheMetrics);
		assert.equal(mergedTurns[1]!.updatedAt, 500);
		assert.equal(mergedTurns[2]!.status, "delivered");
		assert.equal(mergedTurns[2]!.text, "legacy");
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});
