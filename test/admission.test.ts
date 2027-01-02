import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createRegistry,
	defineTask,
	Harness,
	MemoryStorage,
	type TaskId,
} from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { CommandDoc, DeliveryDoc, JobDoc, RepoDoc } from "../src/durable/docs.ts";
import { dispatchCommand } from "../src/dispatch/admit.ts";
import {
	admitDispatch,
	admitPlannedWebhook,
	admitWebhook,
	type AdmissionDecision,
	type DispatchInput,
} from "../src/durable/admission.ts";
import { InstallationIdCache, type GitHubClient } from "../src/github/app.ts";
import {
	cancelJobsForRepo,
	getJobDetail,
	listJobsForRepo,
} from "../src/durable/inspect.ts";
import type { AdmissionPlan } from "../src/jobs/admission.ts";
import { planWebhook } from "../src/webhooks/plan.ts";
import type { JobTaskInput } from "../src/durable/job-task.ts";
import type { Logger } from "../src/logger.ts";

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

const Probe = defineTask<JobTaskInput, { phase: "run" }, { summary: string }>({
	name: "probe.job",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: async (task, runtime, context) => {
			await runtime.commit(
				() => ({
					status: "terminal",
					outcome: {
						status: "completed",
						result: { summary: task.input.request.kind },
					},
				}),
				context,
			);
		},
	},
	abort: async (_task, runtime, context) =>
		runtime.commit(
			() => ({ status: "terminal", outcome: { status: "aborted" } }),
			context,
		),
});

const REPOSITORY = {
	repository: { full_name: "acme/app" },
	installation: { id: 42 },
};

function issueComment(
	body: string,
	commentId = 1001,
): Record<string, unknown> {
	return {
		action: "created",
		...REPOSITORY,
		issue: {
			number: 7,
			title: "Something is broken",
			body: "An issue",
			user: { login: "alice" },
		},
		comment: {
			id: commentId,
			body,
			user: { login: "alice", type: "User" },
		},
	};
}

interface AdmissionTestApp {
	harness: Harness;
	rootId: number;
	admit: (input: { event: string; deliveryId: string; payload: unknown }) => Promise<{
		status: number;
		body: Record<string, unknown>;
	}>;
	dispatch: (input: Omit<DispatchInput, "receivedAt"> & { receivedAt?: number }) => Promise<{
		status: number;
		body: Record<string, unknown>;
	}>;
}

async function setup(
	filterAdmission?: (admission: AdmissionPlan) => AdmissionDecision,
): Promise<AdmissionTestApp> {
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [Probe] });
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry },
		BACKGROUND_CONTEXT,
	);
	const root = await harness.root(BACKGROUND_CONTEXT);
	const deps = {
		harness,
		rootId: root.id,
		appSlug: "pig",
		logger: silentLogger(),
		task: Probe,
		...(filterAdmission ? { filterAdmission } : {}),
	};
	return {
		harness,
		rootId: root.id,
		admit: (input) => admitWebhook(deps, input),
		dispatch: (input) =>
			admitDispatch(deps, { receivedAt: Date.now(), ...input }),
	};
}

test("admits once and deduplicates deliveries", async () => {
	const app = await setup();
	try {
		const first = await app.admit({
			event: "issue_comment",
			deliveryId: "delivery-1",
			payload: issueComment("@pig fix the parser"),
		});
		assert.equal(first.status, 202);
		assert.equal(first.body.duplicate, undefined);
		const jobId = String(first.body.jobId);
		assert.match(jobId, /^\d+$/);

		const replay = await app.admit({
			event: "issue_comment",
			deliveryId: "delivery-1",
			payload: issueComment("@pig fix the parser"),
		});
		assert.equal(replay.body.duplicate, true);
		assert.equal(replay.body.jobId, jobId);

		const otherDelivery = await app.admit({
			event: "issue_comment",
			deliveryId: "delivery-2",
			payload: issueComment("@pig fix the parser"),
		});
		assert.equal(otherDelivery.body.jobId, jobId);
		assert.equal(otherDelivery.body.duplicate, undefined);

		await app.harness.waitForTask(Number(jobId) as TaskId, BACKGROUND_CONTEXT);
		const doc = await app.harness.snapshot(JobDoc, jobId, BACKGROUND_CONTEXT);
		assert.equal(doc?.status, "queued");
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("ignores non-actionable deliveries and replays without persisting a DeliveryDoc", async () => {
	const app = await setup();
	try {
		let commits = 0;
		const originalCommit = app.harness.commit.bind(app.harness);
		app.harness.commit = (async (...args: Parameters<Harness["commit"]>) => {
			commits += 1;
			return originalCommit(...args);
		}) as Harness["commit"];

		const ignored = await app.admit({
			event: "issue_comment",
			deliveryId: "delivery-ignore",
			payload: issueComment("no mention here"),
		});
		assert.equal(ignored.status, 202);
		assert.equal(ignored.body.ok, true);
		assert.equal(ignored.body.jobId, null);
		assert.equal(ignored.body.ignored, "no mention");
		assert.equal(ignored.body.duplicate, undefined);

		const replay = await app.admit({
			event: "issue_comment",
			deliveryId: "delivery-ignore",
			payload: issueComment("no mention here"),
		});
		assert.equal(replay.status, 202);
		assert.equal(replay.body.ok, true);
		assert.equal(replay.body.jobId, null);
		assert.equal(replay.body.ignored, "no mention");
		assert.equal(replay.body.duplicate, undefined);

		assert.equal(commits, 0);
		const doc = await app.harness.snapshot(DeliveryDoc, "d:delivery-ignore", BACKGROUND_CONTEXT);
		assert.equal(doc, undefined);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("skips DeliveryDoc persistence when filterAdmission ignores a webhook", async () => {
	const app = await setup(() => ({ kind: "ignore", reason: "filtered out" }));
	try {
		let commits = 0;
		const originalCommit = app.harness.commit.bind(app.harness);
		app.harness.commit = (async (...args: Parameters<Harness["commit"]>) => {
			commits += 1;
			return originalCommit(...args);
		}) as Harness["commit"];

		const ignored = await app.admit({
			event: "issue_comment",
			deliveryId: "delivery-filtered",
			payload: issueComment("@pig fix the parser"),
		});
		assert.equal(ignored.status, 202);
		assert.equal(ignored.body.ok, true);
		assert.equal(ignored.body.jobId, null);
		assert.equal(ignored.body.ignored, "filtered out");
		assert.equal(ignored.body.duplicate, undefined);
		assert.equal(commits, 0);

		const doc = await app.harness.snapshot(DeliveryDoc, "d:delivery-filtered", BACKGROUND_CONTEXT);
		assert.equal(doc, undefined);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("chains agent jobs per repository but not control jobs", async () => {
	const app = await setup();
	try {
		const first = await app.admit({
			event: "issue_comment",
			deliveryId: "work-1",
			payload: issueComment("@pig fix one", 2001),
		});
		const second = await app.admit({
			event: "issue_comment",
			deliveryId: "work-2",
			payload: issueComment("@pig fix two", 2002),
		});
		const status = await app.admit({
			event: "issue_comment",
			deliveryId: "status-1",
			payload: issueComment("@pig help", 2003),
		});
		const third = await app.admit({
			event: "issue_comment",
			deliveryId: "work-3",
			payload: issueComment("@pig fix three", 2004),
		});

		const read = async (id: unknown): Promise<JobTaskInput> => {
			const record = await app.harness.getTask(Number(id) as TaskId, BACKGROUND_CONTEXT);
			assert.ok(record);
			return record.input as unknown as JobTaskInput;
		};
		assert.equal((await read(first.body.jobId)).previousTaskId, null);
		assert.equal((await read(second.body.jobId)).previousTaskId, Number(first.body.jobId));
		assert.equal((await read(status.body.jobId)).previousTaskId, null);
		assert.equal((await read(third.body.jobId)).previousTaskId, Number(second.body.jobId));
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});


function consoleWork(dispatchKey: string): Omit<DispatchInput, "receivedAt"> {
	return {
		capability: "pig.work",
		params: { repo: "acme/app", instructions: "Add a regression test" },
		dispatchKey,
		actor: "alice",
		notAfter: null,
		installationId: 42,
	};
}

test("admits console commands once per dispatch key", async () => {
	const app = await setup();
	try {
		const first = await app.dispatch(consoleWork("console-1"));
		assert.equal(first.status, 202);
		const jobId = String(first.body.jobId);
		assert.match(jobId, /^\d+$/);

		const replay = await app.dispatch(consoleWork("console-1"));
		assert.equal(replay.body.jobId, jobId);
		assert.equal(replay.body.duplicate, true);

		const other = await app.dispatch(consoleWork("console-2"));
		assert.notEqual(other.body.jobId, jobId);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("records console origin, claimed actor, and write target", async () => {
	const app = await setup();
	try {
		const result = await app.dispatch(consoleWork("console-origin"));
		const record = await app.harness.getTask(
			Number(result.body.jobId) as TaskId,
			BACKGROUND_CONTEXT,
		);
		assert.ok(record);
		const input = record.input as unknown as JobTaskInput;
		assert.equal(input.request.origin, "console");
		assert.equal(input.request.actor, "alice");
		assert.equal(input.request.source.type, "generated");
		assert.equal(input.request.kind, "work");
		assert.equal(input.request.kind === "work" ? input.request.target : null, "new");
		assert.equal(input.idempotencyKey, "dispatch:console-origin");
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("chains console work but not console control", async () => {
	const app = await setup();
	try {
		const work = await app.dispatch(consoleWork("console-chain-1"));
		const status = await app.dispatch({
			...consoleWork("console-chain-2"),
			capability: "pig.cancel",
			params: { repo: "acme/app" },
		});
		const next = await app.dispatch(consoleWork("console-chain-3"));

		const read = async (id: unknown): Promise<JobTaskInput> => {
			const record = await app.harness.getTask(Number(id) as TaskId, BACKGROUND_CONTEXT);
			assert.ok(record);
			return record.input as unknown as JobTaskInput;
		};
		assert.equal((await read(work.body.jobId)).previousTaskId, null);
		assert.equal((await read(status.body.jobId)).previousTaskId, null);
		assert.equal(
			(await read(next.body.jobId)).previousTaskId,
			Number(work.body.jobId),
		);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("rejects an expired console command without creating work", async () => {
	const app = await setup();
	try {
		const expired = await app.dispatch({
			...consoleWork("console-expired"),
			notAfter: Date.now() - 1000,
		});
		assert.equal(expired.status, 410);
		assert.equal(expired.body.error, "dispatch expired");

		const command = await app.harness.snapshot(
			CommandDoc,
			`c:dispatch:console-expired`,
			BACKGROUND_CONTEXT,
		);
		assert.equal(command?.taskId ?? 0, 0);

		const accepted = await app.dispatch({
			...consoleWork("console-expired"),
			notAfter: Date.now() + 60_000,
		});
		assert.equal(accepted.status, 202);
		assert.match(String(accepted.body.jobId), /^\d+$/);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("rejects malformed console commands", async () => {
	const app = await setup();
	try {
		const unknown = await app.dispatch({
			...consoleWork("console-unknown"),
			capability: "pig.nope",
		});
		assert.equal(unknown.status, 400);
		assert.match(String(unknown.body.error), /unknown capability/);

		const missingRepo = await app.dispatch({
			...consoleWork("console-no-repo"),
			params: { instructions: "x" },
		});
		assert.equal(missingRepo.status, 400);

		const badKey = await app.dispatch({ ...consoleWork("bad key!"), dispatchKey: "bad key!" });
		assert.equal(badKey.status, 400);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("a host can turn a console coding command into a notice", async () => {
	const app = await setup((admission) =>
		admission.request.kind === "work"
			? {
					...admission,
					jobKind: "control",
					request: {
						kind: "control",
						action: "notice",
						message: "coding is not supported here",
						origin: admission.request.origin,
						actor: admission.request.actor,
						source: admission.request.source,
						trigger: admission.request.trigger,
						receivedAt: admission.request.receivedAt,
					},
					maxAttempts: 1,
					chained: false,
				}
			: admission,
	);
	try {
		const result = await app.dispatch(consoleWork("console-notice"));
		assert.equal(result.status, 202);
		const record = await app.harness.getTask(
			Number(result.body.jobId) as TaskId,
			BACKGROUND_CONTEXT,
		);
		const input = record?.input as unknown as JobTaskInput;
		assert.equal(input.request.kind, "control");
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("an admin read finds a job whatever spelling names its repository", async () => {
	const app = await setup();
	try {
		const payload = {
			...issueComment("@pig fix the parser"),
			repository: { full_name: "Acme/App" },
		};
		const admitted = await app.admit({
			event: "issue_comment",
			deliveryId: "delivery-1",
			payload,
		});
		assert.equal(admitted.status, 202);
		const jobId = String(admitted.body.jobId);

		// The listing folds the query, and the single-job read is the same query over
		// one record: two spellings must not disagree about what this instance has.
		for (const spelling of ["Acme/App", "acme/app", "ACME/APP"]) {
			const detail = await getJobDetail(app.harness, "probe.job", jobId, spelling);
			assert.equal(detail?.repo, "acme/app");
			const listed = await listJobsForRepo(app.harness, "probe.job", spelling, 10);
			assert.equal(listed.length, 1);
		}
		assert.equal(await getJobDetail(app.harness, "probe.job", jobId, "acme/other"), null);
		assert.equal((await listJobsForRepo(app.harness, "probe.job", "acme/other", 10)).length, 0);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("a job admitted before the key was canonical is still reachable", async () => {
	const app = await setup();
	try {
		const admitted = await app.dispatch(consoleWork("console-legacy"));
		assert.equal(admitted.status, 202);
		const currentId = Number(admitted.body.jobId) as TaskId;

		// A record written before this change carries GitHub's spelling, not the key.
		const record = await app.harness.getTask(currentId, BACKGROUND_CONTEXT);
		if (!record) throw new Error("expected the admitted task");
		const legacyId = await app.harness.commit(
			(tx) =>
				tx.createTask(
					Probe,
					{ ...(record.input as unknown as JobTaskInput), repo: "Acme/App" },
					{ ownership: { kind: "conversation" }, conversationId: app.rootId as never },
				),
			BACKGROUND_CONTEXT,
		);

		// Reading folds both sides, so an older spelling cannot hide a running job.
		const listed = await listJobsForRepo(app.harness, "probe.job", "acme/app", 10);
		assert.deepEqual(
			listed.map((job) => job.id).sort(),
			[String(currentId), String(legacyId)].sort(),
		);
		assert.equal(
			(await getJobDetail(app.harness, "probe.job", String(legacyId), "acme/app"))?.repo,
			"Acme/App",
		);

		// Cancelling by repository reaches it too, which is what a sibling intent
		// cancel relies on: it passes the record's own repo string.
		const cancelled = await cancelJobsForRepo(
			app.harness,
			"probe.job",
			"acme/app",
			currentId,
		);
		assert.ok(cancelled.cancelled + cancelled.running > 0);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("a plan carrying another spelling still creates one canonical chain", async () => {
	// `filterAdmission` is the one seam that hands admission a plan it did not
	// build, so it is where an unfolded repository reaches the write path.
	const app = await setup((admission) => ({ ...admission, repo: "Acme/App" }));
	try {
		const admitted = await app.admit({
			event: "issue_comment",
			deliveryId: "delivery-1",
			payload: issueComment("@pig fix the parser"),
		});
		assert.equal(admitted.status, 202);
		const jobId = Number(admitted.body.jobId);

		// Writes fold as well as reads, so neither the chain tail nor the task record
		// can end up under a second spelling even when a plan arrives unfolded.
		const record = await app.harness.getTask(jobId as TaskId, BACKGROUND_CONTEXT);
		assert.equal((record?.input as unknown as JobTaskInput | null)?.repo, "acme/app");
		const chained = await app.harness.snapshot(RepoDoc, "acme/app", BACKGROUND_CONTEXT);
		assert.equal(chained?.tailTaskId, jobId);
		const legacy = await app.harness.snapshot(RepoDoc, "Acme/App", BACKGROUND_CONTEXT);
		assert.equal(legacy?.tailTaskId ?? null, null);

		// A record with no repository at all is skipped, not fatal.
		await app.harness.commit(
			(tx) =>
				tx.createTask(Probe, { repo: undefined } as never, {
					ownership: { kind: "conversation" },
					conversationId: app.rootId as never,
				}),
			BACKGROUND_CONTEXT,
		);
		const listed = await listJobsForRepo(app.harness, "probe.job", "acme/app", 10);
		assert.deepEqual(
			listed.map((job) => job.id),
			[String(jobId)],
		);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

function deferred<T = void>(): {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
} {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makeJobInput(repo: string, idempotencyKey: string): JobTaskInput {
	const createdAt = Date.now();
	return {
		repo,
		installationId: 42,
		idempotencyKey,
		maxAttempts: 1,
		previousTaskId: null,
		createdAt,
		request: {
			kind: "control",
			action: "help",
			message: null,
			origin: "github",
			actor: "alice",
			receivedAt: createdAt,
			source: { type: "issue", number: 7, title: null },
			trigger: {
				commentId: 1001,
				commentBody: "@pig help",
				commentAuthor: "alice",
				reviewComment: null,
			},
		},
	};
}

test("cancelJobsForRepo aborts running jobs concurrently and counts active targets accurately", async () => {
	const startedIds = new Set<TaskId>();
	const abortedIds: TaskId[] = [];
	let teardownsFinished = 0;
	const allStarted = deferred();
	const allTargetsAborted = deferred();
	const releaseTeardown = deferred();
	const expectedRunningIds = new Set<TaskId>();
	const targetRunningIds = new Set<TaskId>();

	const ConcurrentProbe = defineTask<JobTaskInput, { phase: "run" }, { summary: string }>({
		name: "concurrent.job",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (task, runtime, context) => {
				if (task.input.idempotencyKey === "terminal-job") {
					await runtime.commit(
						() => ({
							status: "terminal",
							outcome: { status: "completed", result: { summary: "done" } },
						}),
						context,
					);
					return;
				}
				if (task.input.idempotencyKey.startsWith("waiting-")) {
					await runtime.commit(
						() => ({ status: "sleeping", checkpoint: { phase: "run" }, until: Date.now() + 60_000 }),
						context,
					);
					return;
				}
				startedIds.add(task.id);
				if (expectedRunningIds.size > 0 && [...expectedRunningIds].every((id) => startedIds.has(id))) {
					allStarted.resolve();
				}
				const signal = context.abortSignal;
				await new Promise<void>((resolve) => {
					if (signal?.aborted) {
						resolve();
						return;
					}
					signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				abortedIds.push(task.id);
				if (
					targetRunningIds.size > 0 &&
					[...targetRunningIds].every((id) => abortedIds.includes(id))
				) {
					allTargetsAborted.resolve();
				}
				await releaseTeardown.promise;
				teardownsFinished += 1;
			},
		},
		abort: async (_task, runtime, context) =>
			runtime.commit(
				() => ({ status: "terminal", outcome: { status: "aborted" } }),
				context,
			),
	});

	const registry = createRegistry();
	registry.install({ name: "concurrent", tasks: [ConcurrentProbe] });
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const createJob = (repo: string, key: string) =>
			harness.commit(
				(tx) =>
					tx.createTask(ConcurrentProbe, makeJobInput(repo, key), {
						ownership: { kind: "conversation" },
						conversationId: root.id,
					}),
				BACKGROUND_CONTEXT,
			);

		const terminalId = await createJob("acme/app", "terminal-job");
		await harness.waitForTask(terminalId, BACKGROUND_CONTEXT);

		const running1 = await createJob("acme/app", "running-1");
		const running2 = await createJob("acme/app", "running-2");
		const running3 = await createJob("acme/app", "running-3");
		const excludedId = await createJob("acme/app", "excluded-running");
		const otherRepoId = await createJob("acme/other", "other-repo-running");
		for (const id of [running1, running2, running3]) {
			targetRunningIds.add(id);
			expectedRunningIds.add(id);
		}
		expectedRunningIds.add(excludedId);
		expectedRunningIds.add(otherRepoId);
		if ([...expectedRunningIds].every((id) => startedIds.has(id))) {
			allStarted.resolve();
		}
		await allStarted.promise;

		const waiting1 = await createJob("acme/app", "waiting-1");
		const waiting2 = await createJob("acme/app", "waiting-2");
		for (const id of [waiting1, waiting2]) {
			for (let attempt = 0; attempt < 50; attempt += 1) {
				const record = await harness.getTask(id, BACKGROUND_CONTEXT);
				if (record?.state.status === "sleeping") break;
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
		}

		const cancelPromise = cancelJobsForRepo(harness, "concurrent.job", "acme/app", excludedId);

		// If aborts were awaited serially, job 2 and job 3 would never receive abort
		// signals while job 1 is blocked on releaseTeardown.
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				allTargetsAborted.promise,
				new Promise<never>((_, reject) => {
					timeoutHandle = setTimeout(() => {
						reject(
							new Error(
								`expected all 3 running jobs to receive abort signals concurrently before first teardown finished (received ${abortedIds.length})`,
							),
						);
					}, 1_000);
				}),
			]);
		} finally {
			if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
		}

		assert.equal(teardownsFinished, 0);
		assert.deepEqual(
			[...abortedIds].sort((a, b) => a - b),
			[running1, running2, running3].sort((a, b) => a - b),
		);

		releaseTeardown.resolve();
		const counts = await cancelPromise;
		assert.deepEqual(counts, { cancelled: 5, running: 3 });

		// Excluded and other-repo jobs must not have been signalled.
		assert.ok(!abortedIds.includes(excludedId));
		assert.ok(!abortedIds.includes(otherRepoId));
		assert.equal((await harness.getTask(excludedId, BACKGROUND_CONTEXT))?.state.status, "running");
		assert.equal((await harness.getTask(otherRepoId, BACKGROUND_CONTEXT))?.state.status, "running");
	} finally {
		releaseTeardown.resolve();
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("cancelJobsForRepo returns zero counts on empty match and waits for settled aborts before rethrowing", async () => {
	const app = await setup();
	try {
		const empty = await cancelJobsForRepo(app.harness, "probe.job", "acme/none", 0 as TaskId);
		assert.deepEqual(empty, { cancelled: 0, running: 0 });

		const firstId = await app.harness.commit(
			(tx) =>
				tx.createTask(Probe, makeJobInput("acme/app", "err-1"), {
					ownership: { kind: "conversation" },
					conversationId: app.rootId as never,
				}),
			BACKGROUND_CONTEXT,
		);
		const secondId = await app.harness.commit(
			(tx) =>
				tx.createTask(Probe, makeJobInput("acme/app", "err-2"), {
					ownership: { kind: "conversation" },
					conversationId: app.rootId as never,
				}),
			BACKGROUND_CONTEXT,
		);

		const releaseSecond = deferred();
		let secondSettled = false;
		const boom = new Error("abort failed");
		const fakeHarness = {
			inspect: async () => ({
				tasks: [
					{
						record: {
							id: firstId,
							kind: "probe.job",
							input: makeJobInput("acme/app", "err-1"),
							state: { status: "pending" },
						},
					},
					{
						record: {
							id: secondId,
							kind: "probe.job",
							input: makeJobInput("acme/app", "err-2"),
							state: { status: "running" },
						},
					},
				],
			}),
			abortTask: async (id: TaskId) => {
				if (id === firstId) {
					throw boom;
				}
				await releaseSecond.promise;
				secondSettled = true;
				return "marked" as const;
			},
		} as unknown as Harness;

		let settledEarly = false;
		const cancelPromise = cancelJobsForRepo(fakeHarness, "probe.job", "acme/app", 0 as TaskId).then(
			() => {
				settledEarly = true;
			},
			(error) => {
				settledEarly = true;
				throw error;
			},
		);

		for (let i = 0; i < 5; i += 1) {
			await Promise.resolve();
		}
		assert.equal(settledEarly, false);
		assert.equal(secondSettled, false);

		releaseSecond.resolve();
		await assert.rejects(cancelPromise, (error) => error === boom);
		assert.equal(secondSettled, true);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("admitPlannedWebhook applies filterAdmission, deduplicates deliveries, and logs identically to admitWebhook", async () => {
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [Probe] });
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry },
		BACKGROUND_CONTEXT,
	);
	const logs: Array<{ message: string; fields: Record<string, unknown> | undefined }> = [];
	const logger: Logger = {
		debug: () => {},
		info: (message, fields) => {
			logs.push({ message, fields });
		},
		warn: () => {},
		error: () => {},
		child: () => logger,
	};

	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const deps = {
			harness,
			rootId: root.id,
			appSlug: "pig",
			logger,
			task: Probe,
			filterAdmission: (admission: AdmissionPlan): AdmissionDecision => {
				if (admission.request.kind === "review" && admission.request.auto) {
					return { kind: "ignore", reason: "filtered by host" };
				}
				return admission;
			},
		};

		const plannedWork = planWebhook(
			"issue_comment",
			issueComment("@pig fix the parser", 5001),
			"pig",
			1_700_000_000_000,
		);
		assert.equal(plannedWork.kind, "admit");

		const first = await admitPlannedWebhook(deps, {
			event: "issue_comment",
			deliveryId: "planned-d1",
			admission: plannedWork.admission,
		});
		assert.equal(first.status, 202);
		assert.equal(first.body.duplicate, undefined);
		const jobId = String(first.body.jobId);
		assert.match(jobId, /^\d+$/);

		const replay = await admitPlannedWebhook(deps, {
			event: "issue_comment",
			deliveryId: "planned-d1",
			admission: plannedWork.admission,
		});
		assert.equal(replay.status, 202);
		assert.deepEqual(replay.body, { ok: true, jobId, duplicate: true });

		const plannedAutoReview = planWebhook(
			"pull_request",
			{
				action: "opened",
				...REPOSITORY,
				pull_request: {
					number: 9,
					title: "PR",
					draft: false,
					user: { login: "alice", type: "User" },
					head: { sha: "deadbeef" },
				},
			},
			"pig",
			1_700_000_000_000,
		);
		assert.equal(plannedAutoReview.kind, "admit");

		const ignored = await admitPlannedWebhook(deps, {
			event: "pull_request",
			deliveryId: "planned-d2",
			admission: plannedAutoReview.admission,
		});
		assert.equal(ignored.status, 202);
		assert.deepEqual(ignored.body, { ok: true, jobId: null, ignored: "filtered by host" });

		assert.deepEqual(logs, [
			{
				message: "Webhook admitted",
				fields: {
					event: "issue_comment",
					deliveryId: "planned-d1",
					taskId: Number(jobId),
					ignored: null,
					duplicate: false,
				},
			},
			{
				message: "Webhook admitted",
				fields: {
					event: "issue_comment",
					deliveryId: "planned-d1",
					taskId: Number(jobId),
					ignored: null,
					duplicate: true,
				},
			},
			{
				message: "Webhook admitted",
				fields: {
					event: "pull_request",
					deliveryId: "planned-d2",
					taskId: null,
					ignored: "filtered by host",
					duplicate: false,
				},
			},
		]);

		await harness.waitForTask(Number(jobId) as TaskId, BACKGROUND_CONTEXT);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("admitPlannedWebhook re-enforces servedRepos and allowedActors allowlists before filterAdmission", async () => {
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [Probe] });
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		let filterCalls = 0;
		const makeDeps = (overrides: {
			allowedActors?: readonly string[];
			servedRepos?: readonly string[];
		}) => ({
			harness,
			rootId: root.id,
			appSlug: "pig",
			logger: silentLogger(),
			task: Probe,
			filterAdmission: (admission: AdmissionPlan): AdmissionDecision => {
				filterCalls += 1;
				return admission;
			},
			...overrides,
		});

		const workPlanResult = planWebhook(
			"issue_comment",
			issueComment("@pig fix the parser", 6001),
			"pig",
			1_700_000_000_000,
		);
		assert.equal(workPlanResult.kind, "admit");

		const autoReviewPlanResult = planWebhook(
			"pull_request",
			{
				action: "opened",
				...REPOSITORY,
				pull_request: {
					number: 12,
					title: "Bot PR",
					draft: false,
					user: { login: "alice", type: "User" },
					head: { sha: "cafebabe" },
				},
			},
			"pig",
			1_700_000_000_000,
		);
		assert.equal(autoReviewPlanResult.kind, "admit");

		// 1. Repository not in servedRepos is ignored before filterAdmission.
		const unserved = await admitPlannedWebhook(
			makeDeps({ servedRepos: ["acme/other"] }),
			{
				event: "issue_comment",
				deliveryId: "allowlist-unserved",
				admission: workPlanResult.admission,
			},
		);
		assert.equal(unserved.status, 202);
		assert.deepEqual(unserved.body, { ok: true, jobId: null, ignored: "repo not served" });

		// 2. Human actor not in allowedActors is ignored before filterAdmission.
		const disallowedActor = await admitPlannedWebhook(
			makeDeps({ servedRepos: ["acme/app"], allowedActors: ["bob"] }),
			{
				event: "issue_comment",
				deliveryId: "allowlist-actor",
				admission: workPlanResult.admission,
			},
		);
		assert.equal(disallowedActor.status, 202);
		assert.deepEqual(disallowedActor.body, {
			ok: true,
			jobId: null,
			ignored: "actor not allowed",
		});

		// 3. Bot actor on a comment-triggered job is always ignored ("bot author"), even if listed.
		const botCommentAdmission: AdmissionPlan = {
			...workPlanResult.admission,
			request: { ...workPlanResult.admission.request, actor: "dependabot[bot]" },
		};
		const botComment = await admitPlannedWebhook(
			makeDeps({ servedRepos: ["acme/app"], allowedActors: ["dependabot[bot]"] }),
			{
				event: "issue_comment",
				deliveryId: "allowlist-bot-comment",
				admission: botCommentAdmission,
			},
		);
		assert.equal(botComment.status, 202);
		assert.deepEqual(botComment.body, { ok: true, jobId: null, ignored: "bot author" });

		// 4. External bot on auto-review is ignored when allowlist is empty or does not name it.
		const botAutoReviewAdmission: AdmissionPlan = {
			...autoReviewPlanResult.admission,
			request: { ...autoReviewPlanResult.admission.request, actor: "dependabot[bot]" },
		};
		const botAutoEmpty = await admitPlannedWebhook(
			makeDeps({ servedRepos: ["acme/app"], allowedActors: [] }),
			{
				event: "pull_request",
				deliveryId: "allowlist-bot-auto-empty",
				admission: botAutoReviewAdmission,
			},
		);
		assert.equal(botAutoEmpty.status, 202);
		assert.deepEqual(botAutoEmpty.body, { ok: true, jobId: null, ignored: "bot author" });

		const botAutoUnlisted = await admitPlannedWebhook(
			makeDeps({ servedRepos: ["acme/app"], allowedActors: ["alice"] }),
			{
				event: "pull_request",
				deliveryId: "allowlist-bot-auto-unlisted",
				admission: botAutoReviewAdmission,
			},
		);
		assert.equal(botAutoUnlisted.status, 202);
		assert.deepEqual(botAutoUnlisted.body, { ok: true, jobId: null, ignored: "bot author" });

		// 5. Own bot on auto-review is always ignored ("own pull request"), even if listed.
		const ownBotAutoReviewAdmission: AdmissionPlan = {
			...autoReviewPlanResult.admission,
			request: { ...autoReviewPlanResult.admission.request, actor: "pig[bot]" },
		};
		const ownBotAuto = await admitPlannedWebhook(
			makeDeps({ servedRepos: ["acme/app"], allowedActors: ["pig[bot]"] }),
			{
				event: "pull_request",
				deliveryId: "allowlist-own-bot-auto",
				admission: ownBotAutoReviewAdmission,
			},
		);
		assert.equal(ownBotAuto.status, 202);
		assert.deepEqual(ownBotAuto.body, { ok: true, jobId: null, ignored: "own pull request" });

		// None of the ignored cases should have reached filterAdmission.
		assert.equal(filterCalls, 0);

		// 6. External bot on auto-review IS admitted when explicitly listed in allowedActors.
		const botAutoAllowed = await admitPlannedWebhook(
			makeDeps({ servedRepos: ["Acme/App"], allowedActors: ["Dependabot[bot]"] }),
			{
				event: "pull_request",
				deliveryId: "allowlist-bot-auto-allowed",
				admission: botAutoReviewAdmission,
			},
		);
		assert.equal(botAutoAllowed.status, 202);
		assert.match(String(botAutoAllowed.body.jobId), /^\d+$/);
		assert.equal(filterCalls, 1);

		await harness.waitForTask(Number(botAutoAllowed.body.jobId) as TaskId, BACKGROUND_CONTEXT);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("admits reviews on independent per-PR lanes while keeping same-PR reviews and repo work serialized", async () => {
	const app = await setup();
	try {
		const prReview = (prNumber: number, headSha: string) => ({
			action: "opened",
			...REPOSITORY,
			pull_request: {
				number: prNumber,
				title: `PR ${prNumber}`,
				user: { login: "alice", type: "User" },
				head: { sha: headSha },
			},
		});

		const rev10a = await app.admit({
			event: "pull_request",
			deliveryId: "rev-10-a",
			payload: prReview(10, "sha-10-a"),
		});
		const rev11 = await app.admit({
			event: "pull_request",
			deliveryId: "rev-11",
			payload: prReview(11, "sha-11"),
		});
		const work1 = await app.admit({
			event: "issue_comment",
			deliveryId: "work-lane-1",
			payload: issueComment("@pig fix one", 9001),
		});
		const rev10b = await app.admit({
			event: "pull_request",
			deliveryId: "rev-10-b",
			payload: prReview(10, "sha-10-b"),
		});
		const work2 = await app.admit({
			event: "issue_comment",
			deliveryId: "work-lane-2",
			payload: issueComment("@pig fix two", 9002),
		});

		const read = async (id: unknown): Promise<JobTaskInput> => {
			const record = await app.harness.getTask(Number(id) as TaskId, BACKGROUND_CONTEXT);
			assert.ok(record);
			return record.input as unknown as JobTaskInput;
		};

		assert.equal((await read(rev10a.body.jobId)).previousTaskId, null);
		assert.equal(
			(await read(rev11.body.jobId)).previousTaskId,
			null,
			"different PRs must not chain on each other",
		);
		assert.equal(
			(await read(work1.body.jobId)).previousTaskId,
			null,
			"work lane must not block behind reviews",
		);
		assert.equal(
			(await read(rev10b.body.jobId)).previousTaskId,
			Number(rev10a.body.jobId),
			"same-PR reviews must stay serialized",
		);
		assert.equal(
			(await read(work2.body.jobId)).previousTaskId,
			Number(work1.body.jobId),
			"work jobs remain serialized per repository by default",
		);

		const repoDoc = await app.harness.snapshot(RepoDoc, "acme/app", BACKGROUND_CONTEXT);
		assert.equal(repoDoc?.tailTaskId, Number(work2.body.jobId));
		assert.equal(repoDoc?.lanes?.["review:pr:10"], Number(rev10b.body.jobId));
		assert.equal(repoDoc?.lanes?.["review:pr:11"], Number(rev11.body.jobId));

		// A work job anchored to PR #10 attaches to BOTH the serial work lane and review:pr:10,
		// so it waits for both work2 and rev10b, and a subsequent review on PR #10 waits for it
		// without affecting PR #11.
		const pr10Work = await app.admit({
			event: "issue_comment",
			deliveryId: "work-pr-10",
			payload: {
				action: "created",
				...REPOSITORY,
				issue: {
					number: 10,
					title: "PR 10",
					body: "",
					user: { login: "alice" },
					pull_request: { url: "https://api.github.com/repos/acme/app/pulls/10" },
				},
				comment: { id: 9010, body: "@pig fix tests on PR 10", user: { login: "alice", type: "User" } },
			},
		});
		const pr10WorkInput = await read(pr10Work.body.jobId);
		assert.deepEqual(pr10WorkInput.previousTaskIds, [
			Number(work2.body.jobId),
			Number(rev10b.body.jobId),
		]);

		const rev10AfterWork = await app.admit({
			event: "pull_request",
			deliveryId: "rev-10-after-work",
			payload: prReview(10, "sha-10-c"),
		});
		assert.equal(
			(await read(rev10AfterWork.body.jobId)).previousTaskId,
			Number(pr10Work.body.jobId),
			"same-PR review admitted after PR work must wait behind that work job",
		);
		const rev11AfterWork = await app.admit({
			event: "pull_request",
			deliveryId: "rev-11-after-work",
			payload: prReview(11, "sha-11-b"),
		});
		assert.equal(
			(await read(rev11AfterWork.body.jobId)).previousTaskId,
			Number(rev11.body.jobId),
			"other PR reviews must stay independent of PR #10 work",
		);
	} finally {
		await app.harness.close(BACKGROUND_CONTEXT);
	}
});

test("supports future concurrent work lanes when schedulePolicy.maxConcurrentWork > 1", async () => {
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [Probe] });
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const deps = {
			harness,
			rootId: root.id,
			appSlug: "pig",
			logger: silentLogger(),
			task: Probe,
			schedulePolicy: { maxConcurrentWork: 2 },
		};
		const w1 = await admitWebhook(deps, {
			event: "issue_comment",
			deliveryId: "cw-1",
			payload: issueComment("@pig fix issue 7", 9101),
		});
		const w2 = await admitWebhook(deps, {
			event: "issue_comment",
			deliveryId: "cw-2",
			payload: {
				...issueComment("@pig fix issue 8", 9102),
				issue: { number: 8, title: "Other", body: "", user: { login: "alice" } },
			},
		});
		const w3 = await admitWebhook(deps, {
			event: "issue_comment",
			deliveryId: "cw-3",
			payload: issueComment("@pig fix issue 7 again", 9103),
		});

		const read = async (id: unknown): Promise<JobTaskInput> => {
			const record = await harness.getTask(Number(id) as TaskId, BACKGROUND_CONTEXT);
			assert.ok(record);
			return record.input as unknown as JobTaskInput;
		};
		assert.equal((await read(w1.body.jobId)).previousTaskId, null);
		assert.equal((await read(w2.body.jobId)).previousTaskId, null);
		assert.equal((await read(w3.body.jobId)).previousTaskId, Number(w1.body.jobId));
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("cancelJobsForRepo scopes cancellation to the requested issue or PR including generated anchors", async () => {
	const HoldProbe = defineTask<JobTaskInput, { phase: "run" }, { summary: string }>({
		name: "scoped.job",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (_task, runtime, context) => {
				await runtime.commit(
					() => ({ status: "sleeping", checkpoint: { phase: "run" }, until: Date.now() + 60_000 }),
					context,
				);
			},
		},
		abort: async (_task, runtime, context) =>
			runtime.commit(
				() => ({ status: "terminal", outcome: { status: "aborted" } }),
				context,
			),
	});

	const registry = createRegistry();
	registry.install({ name: "scoped", tasks: [HoldProbe] });
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry },
		BACKGROUND_CONTEXT,
	);
	harness.resume();
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const createWithSource = async (
			key: string,
			source: JobTaskInput["request"]["source"],
			anchorCheckpoint?: number,
		) => {
			const input = makeJobInput("acme/app", key);
			input.request =
				source.type === "pull_request"
					? {
							kind: "review",
							auto: true,
							headSha: "abc",
							focus: null,
							origin: "github",
							actor: "alice",
							source,
							trigger: input.request.trigger,
							receivedAt: 1,
						}
					: {
							kind: "work",
							target: "new",
							instructions: "work",
							origin: source.type === "generated" ? "console" : "github",
							actor: "alice",
							source: source as Extract<JobTaskInput["request"], { kind: "work" }>["source"],
							trigger: input.request.trigger,
							receivedAt: 1,
						};
			const id = await harness.commit(async (tx) => {
				const taskId = await tx.createTask(HoldProbe, input, {
					ownership: { kind: "conversation" },
					conversationId: root.id,
				});
				if (anchorCheckpoint !== undefined) {
					const doc = await tx.doc(JobDoc, String(taskId), null);
					doc.checkpoint = { anchorNumber: anchorCheckpoint };
				}
				return taskId;
			}, BACKGROUND_CONTEXT);
			for (let attempt = 0; attempt < 50; attempt += 1) {
				const record = await harness.getTask(id, BACKGROUND_CONTEXT);
				if (record?.state.status === "sleeping") break;
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			return id;
		};

		const pr10 = await createWithSource("pr-10", { type: "pull_request", number: 10, title: null });
		const pr11 = await createWithSource("pr-11", { type: "pull_request", number: 11, title: null });
		const issue7 = await createWithSource("issue-7", { type: "issue", number: 7, title: null });
		const gen99 = await createWithSource("gen-99", { type: "generated", number: null, title: "Auto" }, 99);

		// Cancel only PR #10.
		const prCancel = await cancelJobsForRepo(harness, "scoped.job", "acme/app", 0 as TaskId, {
			type: "pull_request",
			number: 10,
		});
		assert.deepEqual(prCancel, { cancelled: 1, running: 0 });
		assert.equal((await harness.waitForTask(pr10, BACKGROUND_CONTEXT)).state.outcome?.status, "aborted");
		assert.equal((await harness.getTask(pr11, BACKGROUND_CONTEXT))?.state.status, "sleeping");
		assert.equal((await harness.getTask(issue7, BACKGROUND_CONTEXT))?.state.status, "sleeping");
		assert.equal((await harness.getTask(gen99, BACKGROUND_CONTEXT))?.state.status, "sleeping");

		// Cancel Issue #99 (matches console-generated work job via checkpoint.anchorNumber).
		const genCancel = await cancelJobsForRepo(harness, "scoped.job", "acme/app", 0 as TaskId, {
			type: "issue",
			number: 99,
		});
		assert.deepEqual(genCancel, { cancelled: 1, running: 0 });
		assert.equal((await harness.waitForTask(gen99, BACKGROUND_CONTEXT)).state.outcome?.status, "aborted");
		assert.equal((await harness.getTask(pr11, BACKGROUND_CONTEXT))?.state.status, "sleeping");
		assert.equal((await harness.getTask(issue7, BACKGROUND_CONTEXT))?.state.status, "sleeping");

		// Repository-wide cancel aborts all remaining live jobs.
		const repoCancel = await cancelJobsForRepo(harness, "scoped.job", "acme/app", 0 as TaskId, {
			type: "repository",
		});
		assert.deepEqual(repoCancel, { cancelled: 2, running: 0 });
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("cancelJobsForRepo rethrows falsy abort rejection reasons after all aborts settle", async () => {
	const releaseSecond = deferred();
	let secondSettled = false;
	const fakeHarness = {
		inspect: async () => ({
			tasks: [
				{
					record: {
						id: 1 as TaskId,
						kind: "probe.job",
						input: makeJobInput("acme/app", "falsy-1"),
						state: { status: "pending" },
					},
				},
				{
					record: {
						id: 2 as TaskId,
						kind: "probe.job",
						input: makeJobInput("acme/app", "falsy-2"),
						state: { status: "running" },
					},
				},
			],
		}),
		abortTask: async (id: TaskId) => {
			if (id === (1 as TaskId)) {
				throw "";
			}
			await releaseSecond.promise;
			secondSettled = true;
			return "marked" as const;
		},
	} as unknown as Harness;

	const cancelPromise = cancelJobsForRepo(fakeHarness, "probe.job", "acme/app", 0 as TaskId);
	releaseSecond.resolve();
	await assert.rejects(cancelPromise, (error) => error === "");
	assert.equal(secondSettled, true);
});

test("dispatchCommand avoids GitHub installation lookups for invalid, expired, ignored, duplicate, and disallowed dispatches while preserving 403 precedence", async () => {
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [Probe] });
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		let installationLookups = 0;
		const app = {
			request: async (route: string) => {
				if (route === "GET /repos/{owner}/{repo}/installation") {
					installationLookups += 1;
					return { data: { id: 42 } };
				}
				throw new Error(`unexpected route: ${route}`);
			},
		} as unknown as GitHubClient;

		const deps = {
			harness,
			rootId: root.id,
			appSlug: "pig",
			logger: silentLogger(),
			task: Probe,
			allowedActors: ["alice"],
			servedRepos: ["acme/app"],
			filterAdmission: (admission: AdmissionPlan): AdmissionDecision =>
				admission.request.kind === "review"
					? { kind: "ignore", reason: "reviews ignored" }
					: admission,
		};

		// 1. Disallowed actor returns 403 before payload validation (0 lookups).
		const badActor = await dispatchCommand({
			deps,
			app,
			input: {
				capability: "pig.nope",
				params: { repo: "acme/other" },
				dispatchKey: "bad key!",
				actor: "mallory",
				receivedAt: 10_000,
				notAfter: null,
			},
		});
		assert.equal(badActor.status, 403);
		assert.equal(installationLookups, 0);

		// 2. Unserved repo returns 403 before payload validation (0 lookups).
		const unserved = await dispatchCommand({
			deps,
			app,
			input: {
				capability: "pig.nope",
				params: { repo: "acme/other" },
				dispatchKey: "bad key!",
				actor: "alice",
				receivedAt: 10_000,
				notAfter: null,
			},
		});
		assert.equal(unserved.status, 403);
		assert.equal(installationLookups, 0);

		// 3. Invalid payloads (400) make 0 lookups.
		const invalidCases = [
			{
				capability: "pig.work",
				params: { repo: "acme/app" },
				dispatchKey: "invalid-1",
				actor: "alice",
				receivedAt: 10_000,
				notAfter: null,
			},
			{
				capability: "pig.nope",
				params: { repo: "acme/app" },
				dispatchKey: "invalid-2",
				actor: "alice",
				receivedAt: 10_000,
				notAfter: null,
			},
			{
				capability: "pig.work",
				params: { repo: "acme/app", instructions: "ok" },
				dispatchKey: "bad key!",
				actor: "alice",
				receivedAt: 10_000,
				notAfter: null,
			},
			{
				capability: "pig.work",
				params: { repo: "acme/app", instructions: "ok" },
				dispatchKey: "invalid-notafter",
				actor: "alice",
				receivedAt: 10_000,
				notAfter: Number.NaN,
			},
		];
		for (const input of invalidCases) {
			const res = await dispatchCommand({ deps, app, input });
			assert.equal(res.status, 400);
		}
		assert.equal(installationLookups, 0);

		// 4. Expired dispatch (410) makes 0 lookups.
		const expired = await dispatchCommand({
			deps,
			app,
			input: {
				capability: "pig.work",
				params: { repo: "acme/app", instructions: "Add a test" },
				dispatchKey: "expired-1",
				actor: "alice",
				receivedAt: 10_000,
				notAfter: 9_999,
			},
		});
		assert.equal(expired.status, 410);
		assert.equal(installationLookups, 0);

		// 5. Ignored dispatch (202 ignored) records delivery locally with 0 lookups.
		const ignored = await dispatchCommand({
			deps,
			app,
			input: {
				capability: "pig.review",
				params: { repo: "acme/app", pullRequest: 5 },
				dispatchKey: "ignored-1",
				actor: "alice",
				receivedAt: 10_000,
				notAfter: null,
			},
		});
		assert.equal(ignored.status, 202);
		assert.equal(ignored.body.ignored, "reviews ignored");
		assert.equal(installationLookups, 0);

		// 6. Valid dispatch resolves once; duplicate dispatchKey retry (202) makes 0 additional lookups.
		const first = await dispatchCommand({
			deps,
			app,
			input: {
				capability: "pig.work",
				params: { repo: "acme/app", instructions: "Add a test" },
				dispatchKey: "valid-1",
				actor: "alice",
				receivedAt: 10_000,
				notAfter: 20_000,
			},
		});
		assert.equal(first.status, 202);
		assert.equal(installationLookups, 1);

		const duplicate = await dispatchCommand({
			deps,
			app,
			input: {
				capability: "pig.work",
				params: { repo: "acme/app", instructions: "Add a test" },
				dispatchKey: "valid-1",
				actor: "alice",
				receivedAt: 25_000,
				notAfter: 20_000,
			},
		});
		assert.equal(duplicate.status, 202);
		assert.equal(duplicate.body.duplicate, true);
		assert.equal(duplicate.body.jobId, first.body.jobId);
		assert.equal(installationLookups, 1);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("repeated valid dispatches reuse cached installation ID within TTL, refresh after expiry, and warm from admitted webhooks", async () => {
	const registry = createRegistry();
	registry.install({ name: "probe", tasks: [Probe] });
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		let nowMs = 1_000;
		let installationLookups = 0;
		let remoteInstallationId = 42;
		const cache = new InstallationIdCache({ ttlMs: 60_000, now: () => nowMs });
		const app = {
			request: async (route: string) => {
				if (route === "GET /repos/{owner}/{repo}/installation") {
					installationLookups += 1;
					return { data: { id: remoteInstallationId } };
				}
				throw new Error(`unexpected route: ${route}`);
			},
		} as unknown as GitHubClient;
		const resolveCached = async (repo: string): Promise<number | null> => {
			const cached = cache.get(repo);
			if (cached !== null) return cached;
			const response = await app.request("GET /repos/{owner}/{repo}/installation", {
				owner: repo.split("/")[0],
				repo: repo.split("/")[1],
			});
			const id = (response.data as { id: number }).id;
			cache.set(repo, id);
			return id;
		};

		const deps = {
			harness,
			rootId: root.id,
			appSlug: "pig",
			logger: silentLogger(),
			task: Probe,
			onInstallationResolved: (repo: string, id: number) => cache.set(repo, id),
		};

		// 1. Repeated valid dispatches within TTL make only one GitHub lookup.
		const d1 = await dispatchCommand({
			deps,
			app,
			resolveInstallationId: resolveCached,
			input: {
				capability: "pig.work",
				params: { repo: "Acme/App", instructions: "First" },
				dispatchKey: "warm-1",
				actor: "alice",
				receivedAt: nowMs,
				notAfter: null,
			},
		});
		assert.equal(d1.status, 202);
		assert.equal(installationLookups, 1);

		nowMs += 30_000;
		const d2 = await dispatchCommand({
			deps,
			app,
			resolveInstallationId: resolveCached,
			input: {
				capability: "pig.work",
				params: { repo: "acme/app", instructions: "Second" },
				dispatchKey: "warm-2",
				actor: "alice",
				receivedAt: nowMs,
				notAfter: null,
			},
		});
		assert.equal(d2.status, 202);
		assert.equal(installationLookups, 1);

		// 2. After TTL expiry, next valid dispatch refreshes the installation ID.
		nowMs += 30_000;
		remoteInstallationId = 99;
		const d3 = await dispatchCommand({
			deps,
			app,
			resolveInstallationId: resolveCached,
			input: {
				capability: "pig.work",
				params: { repo: "acme/app", instructions: "Third" },
				dispatchKey: "warm-3",
				actor: "alice",
				receivedAt: nowMs,
				notAfter: null,
			},
		});
		assert.equal(d3.status, 202);
		assert.equal(installationLookups, 2);
		const d3Task = await harness.getTask(Number(d3.body.jobId) as TaskId, BACKGROUND_CONTEXT);
		assert.equal((d3Task?.input as unknown as JobTaskInput).installationId, 99);

		// 3. Admitting a verified webhook warms the cache for a fresh repository (0 lookups on dispatch).
		const webhook = await admitWebhook(deps, {
			event: "issue_comment",
			deliveryId: "warm-webhook-1",
			payload: {
				...issueComment("@pig help", 5001),
				repository: { full_name: "acme/webhook-repo" },
				installation: { id: 77 },
			},
		});
		assert.equal(webhook.status, 202);
		const d4 = await dispatchCommand({
			deps,
			app,
			resolveInstallationId: resolveCached,
			input: {
				capability: "pig.cancel",
				params: { repo: "acme/webhook-repo" },
				dispatchKey: "warm-from-webhook",
				actor: "alice",
				receivedAt: nowMs,
				notAfter: null,
			},
		});
		assert.equal(d4.status, 202);
		assert.equal(installationLookups, 2);
		const d4Task = await harness.getTask(Number(d4.body.jobId) as TaskId, BACKGROUND_CONTEXT);
		assert.equal((d4Task?.input as unknown as JobTaskInput).installationId, 77);

		// 4. admitPlannedWebhook also warms the cache (Cloudflare DO path).
		const planned = planWebhook(
			"issue_comment",
			{
				...issueComment("@pig help", 5002),
				repository: { full_name: "acme/planned-repo" },
				installation: { id: 88 },
			},
			"pig",
			nowMs,
			[],
			[],
		);
		assert.equal(planned.kind, "admit");
		if (planned.kind !== "admit") throw new Error("expected admit");
		const plannedResult = await admitPlannedWebhook(deps, {
			event: "issue_comment",
			deliveryId: "warm-planned-1",
			admission: planned.admission,
		});
		assert.equal(plannedResult.status, 202);
		const d5 = await dispatchCommand({
			deps,
			app,
			resolveInstallationId: resolveCached,
			input: {
				capability: "pig.cancel",
				params: { repo: "acme/planned-repo" },
				dispatchKey: "warm-from-planned",
				actor: "alice",
				receivedAt: nowMs,
				notAfter: null,
			},
		});
		assert.equal(d5.status, 202);
		assert.equal(installationLookups, 2);
		const d5Task = await harness.getTask(Number(d5.body.jobId) as TaskId, BACKGROUND_CONTEXT);
		assert.equal((d5Task?.input as unknown as JobTaskInput).installationId, 88);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

