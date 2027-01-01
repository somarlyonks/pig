import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { GitHubClient as Octokit } from "../src/github/app.ts";
import {
	createRegistry,
	Harness,
	MemoryStorage,
	type TaskId,
} from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { AppConfig } from "../src/config.ts";
import type { GitHubClients } from "../src/github/app.ts";
import { RepoMetadataLoader } from "../src/github/repo.ts";
import { RepoConfigLoader } from "../src/github/repo-config.ts";
import { defaultRepoConfig } from "../src/repo-config.ts";
import { createJobTask, type JobTaskInput, type JobTaskResult } from "../src/durable/job-task.ts";
import { LocalBriefRunner } from "../src/durable/local-brief.ts";
import type { JobWorkspace } from "../src/durable/workspace.ts";
import { WorkTools, ReviewTools } from "../src/durable/tools.ts";
import type { BriefRunner, ReviewPreparationInput } from "../src/jobs/brief.ts";
import type { CodingJobContext } from "../src/jobs/context.ts";
import { PermanentJobError } from "../src/jobs/errors.ts";
import type { JobRequest, ReviewJobRequest, WorkJobRequest } from "../src/jobs/types.ts";
import { runWorkJob } from "../src/jobs/handlers/work.ts";
import { runReviewJob } from "../src/jobs/handlers/review.ts";
import {
	reviewBriefResult,
	workBriefResult,
	type BriefModelSpec,
	type ReviewBriefRequest,
	type ReviewBriefResult,
	type WorkBriefRequest,
	type WorkBriefResult,
} from "../src/durable/runner-brief.ts";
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

function httpError(status: number): Error & { status: number } {
	return Object.assign(new Error(`HTTP ${status}`), { status });
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * Deterministic concurrency barrier: every participant calls `arrive(name)` and
 * blocks until `expected` participants are simultaneously in flight. Fails fast
 * with a timeout if execution reverted to sequential awaits.
 */
function createBarrier(expected: number, timeoutMs = 1_500) {
	const arrived: string[] = [];
	const gate = deferred<void>();
	const timer = setTimeout(() => {
		gate.reject(
			new Error(
				`Concurrency barrier timed out waiting for ${expected} concurrent calls; only saw [${arrived.join(", ")}]`,
			),
		);
	}, timeoutMs);
	timer.unref();
	return {
		arrived,
		async arrive(name: string): Promise<void> {
			arrived.push(name);
			if (arrived.length >= expected) {
				clearTimeout(timer);
				gate.resolve();
			}
			await gate.promise;
		},
	};
}

/**
 * Tracks simulated network round-trip waves (critical-path depth) across mocked
 * REST calls with a uniform per-request delay. Overlapping calls share a wave;
 * a call that starts after a previous wave finishes starts a new serial wave.
 */
function createWaveTracker(delayMs: number) {
	let completedWave = 0;
	let activeWave = 0;
	let inFlight = 0;
	let maxConcurrent = 0;
	const calls: { name: string; wave: number }[] = [];

	return {
		calls,
		get totalCalls() {
			return calls.length;
		},
		get serialWaves() {
			return completedWave;
		},
		get maxConcurrent() {
			return maxConcurrent;
		},
		async run<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
			const wave = inFlight === 0 ? completedWave + 1 : activeWave;
			if (inFlight === 0) {
				activeWave = wave;
			}
			inFlight += 1;
			maxConcurrent = Math.max(maxConcurrent, inFlight);
			calls.push({ name, wave });
			try {
				await new Promise((resolve) => setTimeout(resolve, delayMs));
				return await fn();
			} finally {
				inFlight -= 1;
				completedWave = Math.max(completedWave, wave);
			}
		},
	};
}

function baseConfig(workspaceRoot: string): AppConfig {
	return {
		appId: 1,
		privateKey: "unused",
		webhookSecret: "unused",
		appSlug: "pig",
		port: 0,
		databasePath: ":memory:",
		workspaceRoot,
		model: undefined,
		thinking: undefined,
		tablePrefix: "pig_",
		jobTimeoutMs: 60_000,
		logLevel: "error",
		adminToken: undefined,
		allowedActors: [],
		servedRepos: [],
		modelGateway: null,
	};
}

const TEST_MODEL_SPEC: BriefModelSpec = {
	provider: "faux",
	id: "faux-1",
	name: "Faux 1",
	api: "openai-completions",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
	thinking: null,
};

function makeCodingContext(options: {
	octokit: Octokit;
	request: WorkJobRequest | ReviewJobRequest;
	brief: BriefRunner;
}): CodingJobContext {
	const controller = new AbortController();
	const config = defaultRepoConfig(30);
	const context: CodingJobContext = {
		job: {
			id: "job-1",
			installationId: 42,
			repo: "acme/app",
			kind: options.request.kind,
			attempts: 1,
			maxAttempts: 1,
			createdAt: Date.now(),
		},
		request: options.request,
		repoInfo: {
			owner: "acme",
			name: "app",
			fullName: "acme/app",
			defaultBranch: "main",
			archived: false,
		},
		config,
		octokit: options.octokit,
		appSlug: "pig",
		appId: 1,
		logger: silentLogger(),
		signal: controller.signal,
		checkpoint: null,
		setCheckpoint: async (value) => {
			context.checkpoint = value;
		},
		setProgressAnchor: () => {},
		cancelRepositoryJobs: async () => ({ cancelled: 0, running: 0 }),
		addEvent: async () => {},
		settings: {
			model: { provider: "faux", modelId: "faux-1" },
			thinking: null,
			timeoutMs: 60_000,
		},
		brief: options.brief,
	};
	return context;
}

function issueWorkRequest(): WorkJobRequest {
	return {
		kind: "work",
		target: "new",
		origin: "github",
		instructions: "Implement the requested fix",
		actor: "alice",
		source: { type: "issue", number: 42, title: "Fix edge case" },
		trigger: {
			commentId: 3002,
			commentBody: "@pig please fix this",
			commentAuthor: "alice",
			reviewComment: null,
		},
		receivedAt: Date.now(),
	};
}

function prWorkRequest(): WorkJobRequest {
	return {
		kind: "work",
		target: "head",
		origin: "github",
		instructions: "Address review feedback",
		actor: "alice",
		source: { type: "pull_request", number: 5, title: "Add feature" },
		trigger: {
			commentId: 2002,
			commentBody: "@pig fix the review comments",
			commentAuthor: "alice",
			reviewComment: null,
		},
		receivedAt: Date.now(),
	};
}

function autoReviewRequest(headSha = "head-sha-1234567890"): ReviewJobRequest {
	return {
		kind: "review",
		auto: true,
		headSha,
		focus: null,
		origin: "github",
		actor: "alice",
		source: { type: "pull_request", number: 5, title: "Add feature" },
		trigger: {
			commentId: null,
			commentBody: null,
			commentAuthor: null,
			reviewComment: null,
		},
		receivedAt: Date.now(),
	};
}

function manualReviewRequest(): ReviewJobRequest {
	return {
		kind: "review",
		auto: false,
		headSha: null,
		focus: null,
		origin: "github",
		actor: "alice",
		source: { type: "pull_request", number: 5, title: "Add feature" },
		trigger: {
			commentId: 3001,
			commentBody: "@pig review",
			commentAuthor: "alice",
			reviewComment: null,
		},
		receivedAt: Date.now(),
	};
}

function helpRequest(actor = "alice"): JobRequest {
	return {
		kind: "control",
		action: "help",
		message: null,
		origin: "github",
		actor,
		source: { type: "issue", number: 7, title: "An issue" },
		trigger: {
			commentId: 1001,
			commentBody: "@pig help",
			commentAuthor: actor,
			reviewComment: null,
		},
		receivedAt: Date.now(),
	};
}

async function runJobTaskTest(options: {
	octokit: Octokit;
	request: JobRequest;
	onGetAvailable?: () => Promise<void>;
	codingHost?: "none" | "remote";
	remoteRunBrief?: (brief: WorkBriefRequest | ReviewBriefRequest) => Promise<WorkBriefResult | ReviewBriefResult>;
}): Promise<{
	record: NonNullable<Awaited<ReturnType<Harness["getTask"]>>>;
	unhandledRejections: unknown[];
}> {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-parallel-"));
	const unhandledRejections: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandledRejections.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);

	const logger = silentLogger();
	const config = baseConfig(workspaceRoot);
	const clients: GitHubClients = {
		app: options.octokit,
		installation: () => options.octokit,
	};
	const registry = createRegistry();
	registry.install(WorkTools);
	registry.install(ReviewTools);
	const models = createModels();
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("No changes needed.")]);
	models.setProvider(faux.provider);

	if (options.onGetAvailable) {
		const originalGetAvailable = models.getAvailable.bind(models);
		const hook = options.onGetAvailable;
		models.getAvailable = async () => {
			await hook();
			return originalGetAvailable();
		};
	}

	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: { extensions: [] },
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspaceRoot }),
		},
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const jobTask = createJobTask({
			config,
			logger,
			clients,
			configLoader: new RepoConfigLoader(30, logger),
			models,
			harness,
			cancelRepoJobs: async () => ({ cancelled: 0, running: 0 }),
			coding:
				options.codingHost === "remote"
					? {
							kind: "remote",
							transport: {
								runBrief: async (brief) => {
									if (options.remoteRunBrief) {
										return options.remoteRunBrief(brief);
									}
									return {
										...workBriefResult(brief.briefId, "head-sha"),
										finalText: "No changes needed.",
									};
								},
								cancelBrief: async () => undefined,
							},
						}
					: { kind: "none" },
		});
		registry.install({ name: "pig.jobs", tasks: [jobTask] });
		harness.resume();

		const input: JobTaskInput = {
			installationId: 42,
			repo: "acme/app",
			request: options.request,
			idempotencyKey: `parallel-${Math.random()}`,
			maxAttempts: 1,
			previousTaskId: null,
			createdAt: Date.now(),
		};
		const taskId = (await harness.commit(
			(tx) =>
				tx.createTask(jobTask, input, {
					ownership: { kind: "conversation" },
					conversationId: root.id,
				}),
			BACKGROUND_CONTEXT,
		)) as TaskId<JobTaskResult>;
		const record = await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
		// Flush microtasks/timers so any stray unhandled rejections would surface.
		await new Promise((resolve) => setTimeout(resolve, 25));
		return { record, unhandledRejections };
	} finally {
		process.off("unhandledRejection", onUnhandled);
		await harness.close(BACKGROUND_CONTEXT);
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
}

test("prepareJob overlaps collaborator permission lookup with repository fetch", async () => {
	const barrier = createBarrier(2);
	const comments: string[] = [];
	const octokit = {
		repos: {
			get: async () => {
				await barrier.arrive("repos.get");
				return {
					data: { full_name: "acme/app", default_branch: "main", archived: false },
				};
			},
			getContent: async () => {
				throw httpError(404);
			},
			getCollaboratorPermissionLevel: async () => {
				await barrier.arrive("repos.getCollaboratorPermissionLevel");
				return { data: { permission: "write" } };
			},
		},
		issues: {
			createComment: async (params: { body: string }) => {
				comments.push(params.body);
				return { data: { id: 1 } };
			},
			updateComment: async () => ({ data: { id: 1 } }),
		},
	} as unknown as Octokit;

	const { record, unhandledRejections } = await runJobTaskTest({
		octokit,
		request: helpRequest(),
	});
	assert.equal(record.state.outcome?.status, "completed");
	assert.equal(unhandledRejections.length, 0);
	assert.deepEqual(new Set(barrier.arrived), new Set(["repos.get", "repos.getCollaboratorPermissionLevel"]));
	assert.equal(comments.length, 1);
});

test("prepareJob rejects archived repositories before authorization without ack or unhandled rejections", async () => {
	const comments: string[] = [];
	const octokit = {
		repos: {
			get: async () => ({
				data: { full_name: "acme/app", default_branch: "main", archived: true },
			}),
			getContent: async () => {
				throw new Error("configLoader.get should not be called for archived repositories");
			},
			getCollaboratorPermissionLevel: async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
				throw httpError(500);
			},
		},
		issues: {
			createComment: async (params: { body: string }) => {
				comments.push(params.body);
				return { data: { id: 1 } };
			},
			updateComment: async () => ({ data: { id: 1 } }),
		},
	} as unknown as Octokit;

	const { record, unhandledRejections } = await runJobTaskTest({
		octokit,
		request: prWorkRequest(),
		codingHost: "remote",
	});
	assert.equal(record.state.outcome?.status, "failed");
	assert.equal(
		record.state.outcome?.status === "failed" ? record.state.outcome.error.message : "",
		"This repository is archived.",
	);
	assert.equal(unhandledRejections.length, 0);
	// Only the failure message is posted (no ack comment).
	assert.equal(comments.length, 1);
	assert.match(comments[0] ?? "", /This repository is archived\./);
	assert.doesNotMatch(comments[0] ?? "", /PiG is working on this request/);
});

test("prepareJob handles fetchRepository failure without unhandled rejections from speculative permission lookup", async () => {
	const octokit = {
		repos: {
			get: async () => {
				throw httpError(502);
			},
			getContent: async () => {
				throw httpError(404);
			},
			getCollaboratorPermissionLevel: async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
				throw httpError(500);
			},
		},
		issues: {
			createComment: async () => ({ data: { id: 1 } }),
			updateComment: async () => ({ data: { id: 1 } }),
		},
	} as unknown as Octokit;

	const { record, unhandledRejections } = await runJobTaskTest({
		octokit,
		request: helpRequest(),
	});
	assert.equal(record.state.outcome?.status, "failed");
	assert.match(
		record.state.outcome?.status === "failed" ? record.state.outcome.error.message : "",
		/502/,
	);
	assert.equal(unhandledRejections.length, 0);
});

test("prepareJob preserves allowlist precedence over 404, read-only, or failing concurrent collaborator lookups", async () => {
	for (const lookupBehavior of [
		() => Promise.reject(httpError(404)),
		() => Promise.resolve({ data: { permission: "read" } }),
		() => Promise.reject(httpError(500)),
	]) {
		const octokit = {
			repos: {
				get: async () => ({
					data: { full_name: "acme/app", default_branch: "main", archived: false },
				}),
				getContent: async () => ({
					data: {
						type: "file",
						content: Buffer.from("permissions:\n  allow: [trusted]\n", "utf8").toString("base64"),
					},
				}),
				getCollaboratorPermissionLevel: lookupBehavior,
			},
			issues: {
				createComment: async () => ({ data: { id: 1 } }),
				updateComment: async () => ({ data: { id: 1 } }),
			},
		} as unknown as Octokit;

		const { record, unhandledRejections } = await runJobTaskTest({
			octokit,
			request: helpRequest("trusted"),
		});
		assert.equal(record.state.outcome?.status, "completed");
		assert.equal(unhandledRejections.length, 0);
	}
});

test("prepareJob never posts an acknowledgment comment for unauthorized actors", async () => {
	const comments: string[] = [];
	const octokit = {
		repos: {
			get: async () => ({
				data: { full_name: "acme/app", default_branch: "main", archived: false },
			}),
			getContent: async () => {
				throw httpError(404);
			},
			getCollaboratorPermissionLevel: async () => ({ data: { permission: "read" } }),
		},
		issues: {
			createComment: async (params: { body: string }) => {
				comments.push(params.body);
				return { data: { id: 1 } };
			},
			updateComment: async () => ({ data: { id: 1 } }),
		},
	} as unknown as Octokit;

	const { record } = await runJobTaskTest({
		octokit,
		request: prWorkRequest(),
		codingHost: "remote",
	});
	assert.equal(record.state.outcome?.status, "failed");
	assert.equal(comments.length, 1);
	assert.match(comments[0] ?? "", /needs write access/);
	assert.doesNotMatch(comments[0] ?? "", /PiG is working on this request/);
});

test("prepareJob overlaps acknowledgment comment with resolveSettings after authorization succeeds", async () => {
	const ackSettingsBarrier = createBarrier(2);
	const octokit = {
		request: async () => ({
			data: { token: "tok", expires_at: new Date(Date.now() + 60 * 60_000).toISOString() },
		}),
		repos: {
			get: async () => ({
				data: { full_name: "acme/app", default_branch: "main", archived: false },
			}),
			getContent: async () => {
				throw httpError(404);
			},
			getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }),
		},
		issues: {
			createComment: async (params: { body: string }) => {
				if (params.body === "PiG is working on this request.") {
					await ackSettingsBarrier.arrive("progress.update(ack)");
				}
				return { data: { id: 1 } };
			},
			updateComment: async () => ({ data: { id: 1 } }),
			listComments: async () => ({ data: [] }),
		},
		pulls: {
			get: async () => ({
				data: {
					number: 5,
					title: "Add feature",
					body: "Body",
					state: "open",
					merged: false,
					user: { login: "alice" },
					head: { sha: "head-sha", ref: "feature", repo: { full_name: "acme/app" } },
					base: { ref: "main", sha: "base-sha" },
				},
			}),
			listReviews: async () => ({ data: [] }),
			listReviewComments: async () => ({ data: [] }),
		},
		users: {
			getByUsername: async () => ({ data: { id: 12345 } }),
		},
	} as unknown as Octokit;

	const { record } = await runJobTaskTest({
		octokit,
		request: prWorkRequest(),
		codingHost: "remote",
		onGetAvailable: async () => {
			await ackSettingsBarrier.arrive("resolveSettings(models.getAvailable)");
		},
	});
	assert.equal(record.state.outcome?.status, "completed");
	assert.deepEqual(
		new Set(ackSettingsBarrier.arrived),
		new Set(["progress.update(ack)", "resolveSettings(models.getAvailable)"]),
	);
});

test("fetchPullRequestContext runs pulls.get, comments, reviews, and review comments concurrently and preserves formatting", async () => {
	const barrier = createBarrier(4);
	let capturedPrompt = "";

	const octokit = {
		pulls: {
			get: async () => {
				await barrier.arrive("pulls.get");
				return {
					data: {
						number: 5,
						title: "Add feature",
						body: "PR body text",
						state: "open",
						merged: false,
						user: { login: "alice" },
						head: { sha: "head-sha", ref: "feature", repo: { full_name: "acme/app" } },
						base: { ref: "main", sha: "base-sha" },
					},
				};
			},
			listReviews: async (params: { per_page: number }) => {
				assert.equal(params.per_page, 20);
				await barrier.arrive("pulls.listReviews");
				return {
					data: [
						{
							user: { login: "bob" },
							state: "CHANGES_REQUESTED",
							body: "Please handle null input.",
						},
					],
				};
			},
			listReviewComments: async (params: { per_page: number }) => {
				assert.equal(params.per_page, 50);
				await barrier.arrive("pulls.listReviewComments");
				return {
					data: [
						{
							path: "src/app.ts",
							line: 42,
							original_line: 40,
							user: { login: "carol" },
							body: "Guard against undefined here.",
						},
					],
				};
			},
		},
		issues: {
			listComments: async (params: { per_page: number }) => {
				assert.equal(params.per_page, 50);
				await barrier.arrive("issues.listComments");
				return {
					data: [
						{ id: 2000, user: { login: "pig[bot]" }, body: "bot comment filtered" },
						{ id: 2001, user: { login: "dave" }, body: "Looks close!" },
						{ id: 2002, user: { login: "alice" }, body: "@pig fix the review comments" },
					],
				};
			},
		},
		users: {
			getByUsername: async () => ({ data: { id: 12345 } }),
		},
	} as unknown as Octokit;

	const brief: BriefRunner = {
		remoteUrl: "https://github.com/acme/app.git",
		model: TEST_MODEL_SPEC,
		reviewInstructions: "review",
		workInstructions: "work",
		reviewDiff: "git-diff-tool",
		getGitToken: async () => "tok",
		runReviewBrief: async () => {
			throw new Error("not used");
		},
		runWorkBrief: async (workBrief) => {
			capturedPrompt = workBrief.prompt;
			return {
				...workBriefResult(workBrief.briefId, "head-sha"),
				finalText: "No changes needed.",
			};
		},
	};

	const context = makeCodingContext({
		octokit,
		request: prWorkRequest(),
		brief,
	});
	const outcome = await runWorkJob(context);
	assert.equal((outcome.result as { noChanges?: boolean }).noChanges, true);
	assert.deepEqual(
		new Set(barrier.arrived),
		new Set(["pulls.get", "issues.listComments", "pulls.listReviews", "pulls.listReviewComments"]),
	);
	assert.match(capturedPrompt, /<conversation>\n@dave: Looks close!\n<\/conversation>/);
	assert.doesNotMatch(capturedPrompt, /bot comment filtered/);
	assert.match(
		capturedPrompt,
		/<review_comments>\nReview by @bob \(CHANGES_REQUESTED\): Please handle null input\.\nsrc\/app\.ts:42 — @carol: Guard against undefined here\.\n<\/review_comments>/,
	);
});

test("fetchPullRequestContext prioritizes pulls.get rejection and PermanentJobError guards over parallel list rejections", async () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		const scenarios: Array<{
			name: string;
			pullsGet: () => Promise<unknown>;
			expectedError: RegExp;
			expectPermanent: boolean;
		}> = [
			{
				name: "pulls.get rejection",
				pullsGet: async () => {
					throw new Error("pulls.get 502 boom");
				},
				expectedError: /pulls\.get 502 boom/,
				expectPermanent: false,
			},
			{
				name: "closed PR",
				pullsGet: async () => ({
					data: {
						number: 5,
						title: "Closed",
						body: "",
						state: "closed",
						merged: false,
						user: { login: "alice" },
						head: { sha: "head-sha", ref: "feature", repo: { full_name: "acme/app" } },
						base: { ref: "main", sha: "base-sha" },
					},
				}),
				expectedError: /^This pull request is closed or merged\.$/,
				expectPermanent: true,
			},
			{
				name: "merged PR",
				pullsGet: async () => ({
					data: {
						number: 5,
						title: "Merged",
						body: "",
						state: "open",
						merged: true,
						user: { login: "alice" },
						head: { sha: "head-sha", ref: "feature", repo: { full_name: "acme/app" } },
						base: { ref: "main", sha: "base-sha" },
					},
				}),
				expectedError: /^This pull request is closed or merged\.$/,
				expectPermanent: true,
			},
			{
				name: "fork PR",
				pullsGet: async () => ({
					data: {
						number: 5,
						title: "Fork",
						body: "",
						state: "open",
						merged: false,
						user: { login: "alice" },
						head: { sha: "head-sha", ref: "feature", repo: { full_name: "contributor/app" } },
						base: { ref: "main", sha: "base-sha" },
					},
				}),
				expectedError: /This pull request comes from a fork\./,
				expectPermanent: true,
			},
			{
				name: "default branch PR",
				pullsGet: async () => ({
					data: {
						number: 5,
						title: "Default branch",
						body: "",
						state: "open",
						merged: false,
						user: { login: "alice" },
						head: { sha: "head-sha", ref: "main", repo: { full_name: "acme/app" } },
						base: { ref: "main", sha: "base-sha" },
					},
				}),
				expectedError: /^PiG will not commit to the default branch\.$/,
				expectPermanent: true,
			},
		];

		for (const scenario of scenarios) {
			const octokit = {
				pulls: {
					get: scenario.pullsGet,
					listReviews: async () => {
						throw new Error("listReviews boom");
					},
					listReviewComments: async () => {
						throw new Error("listReviewComments boom");
					},
				},
				issues: {
					listComments: async () => {
						throw new Error("listComments boom");
					},
				},
				users: {
					getByUsername: async () => ({ data: { id: 12345 } }),
				},
			} as unknown as Octokit;

			const brief: BriefRunner = {
				remoteUrl: "https://github.com/acme/app.git",
				model: TEST_MODEL_SPEC,
				reviewInstructions: "review",
				workInstructions: "work",
				reviewDiff: "git-diff-tool",
				getGitToken: async () => {
					throw new Error("token boom");
				},
				runReviewBrief: async () => {
					throw new Error("not used");
				},
				runWorkBrief: async () => {
					throw new Error("runWorkBrief should not be called");
				},
			};

			await assert.rejects(
				() => runWorkJob(makeCodingContext({ octokit, request: prWorkRequest(), brief })),
				(error: unknown) => {
					if (!(error instanceof Error)) return false;
					if (scenario.expectPermanent && !(error instanceof PermanentJobError)) return false;
					return scenario.expectedError.test(error.message);
				},
				`Unexpected error for ${scenario.name}`,
			);
		}

		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

test("runReviewJob overlaps auto-review reaction, fetchChangedFiles, and getGitToken in remote mode", async () => {
	const barrier = createBarrier(3);
	let deletedReactionId: number | null = null;

	const octokit = {
		pulls: {
			get: async () => ({
				data: {
					number: 5,
					title: "Add feature",
					body: "PR body",
					state: "open",
					merged: false,
					draft: false,
					user: { login: "alice" },
					head: { sha: "head-sha-1234567890", ref: "feature" },
					base: { ref: "main", sha: "base-sha" },
				},
			}),
			listReviews: async () => ({ data: [] }),
			listFiles: async () => {
				await barrier.arrive("pulls.listFiles");
				return {
					data: [{ filename: "src/app.ts", status: "modified", additions: 3, deletions: 1 }],
				};
			},
			createReview: async () => ({
				data: { html_url: "https://github.com/acme/app/pull/5#review" },
			}),
		},
		reactions: {
			createForIssue: async () => {
				await barrier.arrive("reactions.createForIssue");
				return { data: { id: 77 } };
			},
			deleteForIssue: async (params: { reaction_id: number }) => {
				deletedReactionId = params.reaction_id;
				return { data: {} };
			},
		},
	} as unknown as Octokit;

	const brief: BriefRunner = {
		remoteUrl: "https://github.com/acme/app.git",
		model: TEST_MODEL_SPEC,
		reviewInstructions: "review",
		workInstructions: "work",
		reviewDiff: "git-diff-tool",
		getGitToken: async () => {
			await barrier.arrive("brief.getGitToken");
			return "git-tok";
		},
		runWorkBrief: async () => {
			throw new Error("not used");
		},
		runReviewBrief: async (reviewBrief) => {
			assert.equal(reviewBrief.gitToken, "git-tok");
			assert.equal(reviewBrief.changedFiles.length, 1);
			return {
				...reviewBriefResult(reviewBrief.briefId),
				finalText: "Looks good",
				review: { summary: "LGTM", verdict: "approve", findings: [] },
				diffIndex: { files: [], additions: 0, deletions: 0, truncated: false },
			};
		},
	};

	const context = makeCodingContext({
		octokit,
		request: autoReviewRequest(),
		brief,
	});
	await runReviewJob(context);
	assert.deepEqual(
		new Set(barrier.arrived),
		new Set(["reactions.createForIssue", "pulls.listFiles", "brief.getGitToken"]),
	);
	assert.equal(deletedReactionId, 77);
});

test("runReviewJob overlaps auto-review reaction, prepareReview, and getGitToken in local mode", async () => {
	const barrier = createBarrier(3);
	let listFilesCalled = false;
	let deletedReactionId: number | null = null;

	const octokit = {
		pulls: {
			get: async () => ({
				data: {
					number: 5,
					title: "Add feature",
					body: "PR body",
					state: "open",
					merged: false,
					draft: false,
					user: { login: "alice" },
					head: { sha: "head-sha-1234567890", ref: "feature" },
					base: { ref: "main", sha: "base-sha" },
				},
			}),
			listReviews: async () => ({ data: [] }),
			listFiles: async () => {
				listFilesCalled = true;
				return {
					data: [{ filename: "src/app.ts", status: "modified", additions: 3, deletions: 1 }],
				};
			},
			createReview: async () => ({
				data: { html_url: "https://github.com/acme/app/pull/5#review" },
			}),
		},
		reactions: {
			createForIssue: async () => {
				await barrier.arrive("reactions.createForIssue");
				return { data: { id: 77 } };
			},
			deleteForIssue: async (params: { reaction_id: number }) => {
				deletedReactionId = params.reaction_id;
				return { data: {} };
			},
		},
	} as unknown as Octokit;

	const brief: BriefRunner = {
		remoteUrl: "https://github.com/acme/app.git",
		model: TEST_MODEL_SPEC,
		reviewInstructions: "review",
		workInstructions: "work",
		reviewDiff: "checkout-file",
		getGitToken: async () => {
			await barrier.arrive("brief.getGitToken");
			return "git-tok";
		},
		prepareReview: async (_input: ReviewPreparationInput) => {
			await barrier.arrive("brief.prepareReview");
			return {
				status: "ready",
				diffTruncated: false,
				changedFiles: [{ filename: "src/app.ts", status: "modified", additions: 3, deletions: 1 }],
			};
		},
		runWorkBrief: async () => {
			throw new Error("not used");
		},
		runReviewBrief: async (reviewBrief) => {
			assert.equal(reviewBrief.gitToken, "git-tok");
			assert.equal(reviewBrief.changedFiles.length, 1);
			return {
				...reviewBriefResult(reviewBrief.briefId),
				finalText: "Looks good",
				review: { summary: "LGTM", verdict: "approve", findings: [] },
				diffIndex: { files: [], additions: 0, deletions: 0, truncated: false },
			};
		},
	};

	const context = makeCodingContext({
		octokit,
		request: autoReviewRequest(),
		brief,
	});
	await runReviewJob(context);
	assert.deepEqual(
		new Set(barrier.arrived),
		new Set(["reactions.createForIssue", "brief.prepareReview", "brief.getGitToken"]),
	);
	assert.equal(listFilesCalled, false);
	assert.equal(deletedReactionId, 77);
});

test("runReviewJob always removes the auto-review eyes reaction even when fetchChangedFiles or getGitToken rejects", async () => {
	for (const failingStep of ["fetchChangedFiles", "getGitToken"] as const) {
		const reactionGate = deferred<{ data: { id: number } }>();
		const deleted: number[] = [];

		const octokit = {
			pulls: {
				get: async () => ({
					data: {
						number: 5,
						title: "Add feature",
						body: "PR body",
						state: "open",
						merged: false,
						draft: false,
						user: { login: "alice" },
						head: { sha: "head-sha-1234567890", ref: "feature" },
						base: { ref: "main", sha: "base-sha" },
					},
				}),
				listReviews: async () => ({ data: [] }),
				listFiles: async () => {
					if (failingStep === "fetchChangedFiles") {
						// Resolve the reaction AFTER listFiles rejects so finally must await reactionPromise.
						setTimeout(() => reactionGate.resolve({ data: { id: 88 } }), 15);
						throw new Error("listFiles boom");
					}
					return { data: [] };
				},
			},
			reactions: {
				createForIssue: () => reactionGate.promise,
				deleteForIssue: async (params: { reaction_id: number }) => {
					deleted.push(params.reaction_id);
					return { data: {} };
				},
			},
		} as unknown as Octokit;

		const brief: BriefRunner = {
			remoteUrl: "https://github.com/acme/app.git",
			model: TEST_MODEL_SPEC,
			reviewInstructions: "review",
			workInstructions: "work",
			reviewDiff: "git-diff-tool",
			getGitToken: async () => {
				if (failingStep === "getGitToken") {
					setTimeout(() => reactionGate.resolve({ data: { id: 99 } }), 15);
					throw new Error("token boom");
				}
				return "tok";
			},
			runWorkBrief: async () => {
				throw new Error("not used");
			},
			runReviewBrief: async () => {
				throw new Error("not used");
			},
		};

		const context = makeCodingContext({
			octokit,
			request: autoReviewRequest(),
			brief,
		});
		await assert.rejects(
			() => runReviewJob(context),
			failingStep === "fetchChangedFiles" ? /listFiles boom/ : /token boom/,
		);
		assert.deepEqual(deleted, [failingStep === "fetchChangedFiles" ? 88 : 99]);
	}
});

test("simulated latency: pull request work job saves at least 3 serial round trips during startup", async () => {
	const tracker = createWaveTracker(20);
	const octokit = {
		request: () =>
			tracker.run("app.getInstallationToken", () => ({
				data: { token: "tok", expires_at: new Date(Date.now() + 60 * 60_000).toISOString() },
			})),
		repos: {
			get: () =>
				tracker.run("repos.get", () => ({
					data: { full_name: "acme/app", default_branch: "main", archived: false },
				})),
			getContent: () =>
				tracker.run("repos.getContent", () => {
					throw httpError(404);
				}),
			getCollaboratorPermissionLevel: () =>
				tracker.run("repos.getCollaboratorPermissionLevel", () => ({
					data: { permission: "write" },
				})),
		},
		issues: {
			createComment: () => tracker.run("issues.createComment", () => ({ data: { id: 1 } })),
			updateComment: async () => ({ data: { id: 1 } }),
			listComments: () => tracker.run("issues.listComments", () => ({ data: [] })),
		},
		pulls: {
			get: () =>
				tracker.run("pulls.get", () => ({
					data: {
						number: 5,
						title: "Add feature",
						body: "Body",
						state: "open",
						merged: false,
						user: { login: "alice" },
						head: { sha: "head-sha", ref: "feature", repo: { full_name: "acme/app" } },
						base: { ref: "main", sha: "base-sha" },
					},
				})),
			listReviews: () => tracker.run("pulls.listReviews", () => ({ data: [] })),
			listReviewComments: () => tracker.run("pulls.listReviewComments", () => ({ data: [] })),
		},
		users: {
			getByUsername: () => tracker.run("users.getByUsername", () => ({ data: { id: 12345 } })),
		},
	} as unknown as Octokit;

	const { record } = await runJobTaskTest({
		octokit,
		request: prWorkRequest(),
		codingHost: "remote",
	});
	assert.equal(record.state.outcome?.status, "completed");
	// Startup + pre-push/post-brief pulls.get calls:
	// Previously sequential: 12 calls = 11 serial waves (only botAuthor+token overlapped).
	// Now: repos.get+permission overlap (-1), listComments+listReviews+listReviewComments overlap (-2) => 3 fewer serial waves!
	const savedRoundTrips = tracker.totalCalls - tracker.serialWaves;
	assert.ok(
		savedRoundTrips >= 4,
		`Expected at least 4 overlapped round trips total (3 newly parallelized + 1 existing), got ${savedRoundTrips} (${tracker.totalCalls} calls across ${tracker.serialWaves} waves)`,
	);
	assert.ok(tracker.maxConcurrent >= 3, `Expected at least 3 concurrent REST calls, got ${tracker.maxConcurrent}`);
});

test("simulated latency: automatic review job saves at least 2 serial round trips during startup", async () => {
	const tracker = createWaveTracker(20);
	const octokit = {
		request: () =>
			tracker.run("app.getInstallationToken", () => ({
				data: { token: "tok", expires_at: new Date(Date.now() + 60 * 60_000).toISOString() },
			})),
		repos: {
			get: () =>
				tracker.run("repos.get", () => ({
					data: { full_name: "acme/app", default_branch: "main", archived: false },
				})),
			getContent: () =>
				tracker.run("repos.getContent", () => {
					throw httpError(404);
				}),
			getCollaboratorPermissionLevel: async () => {
				throw new Error("auto-review must not check collaborator permission");
			},
		},
		issues: {
			createComment: async () => ({ data: { id: 1 } }),
			updateComment: async () => ({ data: { id: 1 } }),
		},
		pulls: {
			get: () =>
				tracker.run("pulls.get", () => ({
					data: {
						number: 5,
						title: "Add feature",
						body: "Body",
						state: "open",
						merged: false,
						draft: false,
						user: { login: "alice" },
						head: { sha: "head-sha-1234567890", ref: "feature" },
						base: { ref: "main", sha: "base-sha" },
					},
				})),
			listReviews: () => tracker.run("pulls.listReviews", () => ({ data: [] })),
			listFiles: () =>
				tracker.run("pulls.listFiles", () => ({
					data: [{ filename: "src/app.ts", status: "modified", additions: 1, deletions: 0 }],
				})),
			createReview: async () => ({
				data: { html_url: "https://github.com/acme/app/pull/5#review" },
			}),
		},
		reactions: {
			createForIssue: () => tracker.run("reactions.createForIssue", () => ({ data: { id: 55 } })),
			deleteForIssue: async () => ({ data: {} }),
		},
	} as unknown as Octokit;

	const { record } = await runJobTaskTest({
		octokit,
		request: autoReviewRequest(),
		codingHost: "remote",
		remoteRunBrief: async (brief) => ({
			...reviewBriefResult(brief.briefId),
			finalText: "LGTM",
			review: { summary: "LGTM", verdict: "approve", findings: [] },
			diffIndex: { files: [], additions: 0, deletions: 0, truncated: false },
		}),
	});
	assert.equal(record.state.outcome?.status, "completed");
	// reactions.createForIssue + pulls.listFiles + app.getInstallationToken all overlap in 1 wave (-2 serial round trips).
	const savedRoundTrips = tracker.totalCalls - tracker.serialWaves;
	assert.ok(
		savedRoundTrips >= 2,
		`Expected at least 2 fewer serial round trips on auto-review, got ${savedRoundTrips} (${tracker.totalCalls} calls across ${tracker.serialWaves} waves)`,
	);
	assert.ok(tracker.maxConcurrent >= 3, `Expected at least 3 concurrent REST calls, got ${tracker.maxConcurrent}`);
});

test("simulated latency: manual review job overlaps permission check and changedFiles+gitToken (2 fewer serial round trips)", async () => {
	const tracker = createWaveTracker(20);
	const octokit = {
		request: () =>
			tracker.run("app.getInstallationToken", () => ({
				data: { token: "tok", expires_at: new Date(Date.now() + 60 * 60_000).toISOString() },
			})),
		repos: {
			get: () =>
				tracker.run("repos.get", () => ({
					data: { full_name: "acme/app", default_branch: "main", archived: false },
				})),
			getContent: () =>
				tracker.run("repos.getContent", () => {
					throw httpError(404);
				}),
			getCollaboratorPermissionLevel: () =>
				tracker.run("repos.getCollaboratorPermissionLevel", () => ({
					data: { permission: "write" },
				})),
		},
		issues: {
			createComment: () => tracker.run("issues.createComment", () => ({ data: { id: 1 } })),
			updateComment: async () => ({ data: { id: 1 } }),
		},
		pulls: {
			get: () =>
				tracker.run("pulls.get", () => ({
					data: {
						number: 5,
						title: "Add feature",
						body: "Body",
						state: "open",
						merged: false,
						draft: false,
						user: { login: "alice" },
						head: { sha: "head-sha-1234567890", ref: "feature" },
						base: { ref: "main", sha: "base-sha" },
					},
				})),
			listReviews: () => tracker.run("pulls.listReviews", () => ({ data: [] })),
			listFiles: () =>
				tracker.run("pulls.listFiles", () => ({
					data: [{ filename: "src/app.ts", status: "modified", additions: 1, deletions: 0 }],
				})),
			createReview: async () => ({
				data: { html_url: "https://github.com/acme/app/pull/5#review" },
			}),
		},
	} as unknown as Octokit;

	const { record } = await runJobTaskTest({
		octokit,
		request: manualReviewRequest(),
		codingHost: "remote",
		remoteRunBrief: async (brief) => ({
			...reviewBriefResult(brief.briefId),
			finalText: "LGTM",
			review: { summary: "LGTM", verdict: "approve", findings: [] },
			diffIndex: { files: [], additions: 0, deletions: 0, truncated: false },
		}),
	});
	assert.equal(record.state.outcome?.status, "completed");
	// repos.get+permission (-1) and listFiles+getGitToken (-1) => 2 fewer serial round trips.
	const savedRoundTrips = tracker.totalCalls - tracker.serialWaves;
	assert.ok(
		savedRoundTrips >= 2,
		`Expected at least 2 fewer serial round trips on manual review, got ${savedRoundTrips} (${tracker.totalCalls} calls across ${tracker.serialWaves} waves)`,
	);
});

test("runWorkJob overlaps issue context, comments, bot author, and git token in 1 pre-brief wave", async () => {
	const barrier = createBarrier(4);
	const tracker = createWaveTracker(20);
	let capturedPrompt = "";
	let capturedAuthor: { name: string; email: string } | null = null;
	let capturedToken = "";

	const octokit = {
		issues: {
			get: () =>
				tracker.run("issues.get", async () => {
					await barrier.arrive("issues.get");
					return {
						data: {
							number: 42,
							title: "Fix edge case",
							body: "Issue description",
							state: "open",
							user: { login: "alice" },
						},
					};
				}),
			listComments: () =>
				tracker.run("issues.listComments", async () => {
					await barrier.arrive("issues.listComments");
					return {
						data: [
							{ id: 3000, user: { login: "pig[bot]" }, body: "bot comment filtered" },
							{ id: 3001, user: { login: "bob" }, body: "Reproduced on main" },
							{ id: 3002, user: { login: "alice" }, body: "@pig please fix this" },
						],
					};
				}),
		},
		users: {
			getByUsername: () =>
				tracker.run("users.getByUsername", async () => {
					await barrier.arrive("users.getByUsername");
					return { data: { id: 12345 } };
				}),
		},
	} as unknown as Octokit;

	const brief: BriefRunner = {
		remoteUrl: "https://github.com/acme/app.git",
		model: TEST_MODEL_SPEC,
		reviewInstructions: "review",
		workInstructions: "work",
		reviewDiff: "git-diff-tool",
		getGitToken: () =>
			tracker.run("brief.getGitToken", async () => {
				await barrier.arrive("brief.getGitToken");
				return "git-tok";
			}),
		runReviewBrief: async () => {
			throw new Error("not used");
		},
		runWorkBrief: async (workBrief) => {
			capturedPrompt = workBrief.prompt;
			capturedAuthor = workBrief.commitAuthor;
			capturedToken = workBrief.gitToken;
			return {
				...workBriefResult(workBrief.briefId, "base-sha"),
				finalText: "No changes needed.",
			};
		},
	};

	const context = makeCodingContext({
		octokit,
		request: issueWorkRequest(),
		brief,
	});
	const outcome = await runWorkJob(context);
	assert.equal((outcome.result as { noChanges?: boolean }).noChanges, true);
	assert.deepEqual(
		new Set(barrier.arrived),
		new Set(["issues.get", "issues.listComments", "users.getByUsername", "brief.getGitToken"]),
	);
	assert.equal(tracker.totalCalls, 4);
	assert.equal(tracker.serialWaves, 1);
	assert.equal(tracker.maxConcurrent, 4);
	assert.deepEqual(capturedAuthor, {
		name: "pig[bot]",
		email: "12345+pig[bot]@users.noreply.github.com",
	});
	assert.equal(capturedToken, "git-tok");
	assert.match(capturedPrompt, /<issue_description>\nIssue description\n<\/issue_description>/);
	assert.match(capturedPrompt, /<conversation>\n@bob: Reproduced on main\n<\/conversation>/);
	assert.doesNotMatch(capturedPrompt, /bot comment filtered/);
});

test("runWorkJob preserves PermanentJobError precedence on closed or PR issue targets when concurrent calls fail", async () => {
	for (const scenario of [
		{
			name: "closed issue",
			issue: { number: 42, title: "Closed", body: "", state: "closed", user: { login: "alice" } },
			expected: /This issue is closed/,
		},
		{
			name: "pull request target",
			issue: {
				number: 42,
				title: "Actually a PR",
				body: "",
				state: "open",
				pull_request: { url: "https://api.github.com/repos/acme/app/pulls/42" },
				user: { login: "alice" },
			},
			expected: /pull request, not an issue/,
		},
	]) {
		const octokit = {
			issues: {
				get: async () => ({ data: scenario.issue }),
				listComments: async () => {
					throw new Error("comments failed");
				},
			},
			users: {
				getByUsername: async () => ({ data: { id: 12345 } }),
			},
		} as unknown as Octokit;

		const brief: BriefRunner = {
			remoteUrl: "https://github.com/acme/app.git",
			model: TEST_MODEL_SPEC,
			reviewInstructions: "review",
			workInstructions: "work",
			reviewDiff: "git-diff-tool",
			getGitToken: async () => {
				throw new Error("token failed");
			},
			runReviewBrief: async () => {
				throw new Error("not used");
			},
			runWorkBrief: async () => {
				throw new Error("runWorkBrief should not be called");
			},
		};

		const context = makeCodingContext({
			octokit,
			request: issueWorkRequest(),
			brief,
		});
		await assert.rejects(
			() => runWorkJob(context),
			(error: unknown) =>
				error instanceof PermanentJobError && scenario.expected.test(error.message),
			`Expected PermanentJobError for ${scenario.name}`,
		);
	}
});

test("runWorkJob overlaps PR setup in 1 pre-brief wave and skips the redundant pre-brief pulls.get", async () => {
	const wave1Barrier = createBarrier(6);
	const tracker = createWaveTracker(20);
	let pullsGetCount = 0;
	let pullsGetBeforeBrief = 0;
	let preBriefWaves = 0;

	const octokit = {
		pulls: {
			get: () =>
				tracker.run("pulls.get", async () => {
					pullsGetCount += 1;
					if (pullsGetCount === 1) {
						await wave1Barrier.arrive("pulls.get");
					}
					return {
						data: {
							number: 5,
							title: "Add feature",
							body: "PR body",
							state: "open",
							merged: false,
							user: { login: "alice" },
							head: { sha: "head-sha", ref: "feature", repo: { full_name: "acme/app" } },
							base: { ref: "main", sha: "base-sha" },
						},
					};
				}),
			listReviews: () =>
				tracker.run("pulls.listReviews", async () => {
					await wave1Barrier.arrive("pulls.listReviews");
					return { data: [] };
				}),
			listReviewComments: () =>
				tracker.run("pulls.listReviewComments", async () => {
					await wave1Barrier.arrive("pulls.listReviewComments");
					return { data: [] };
				}),
		},
		issues: {
			listComments: () =>
				tracker.run("issues.listComments", async () => {
					await wave1Barrier.arrive("issues.listComments");
					return { data: [] };
				}),
		},
		users: {
			getByUsername: () =>
				tracker.run("users.getByUsername", async () => {
					await wave1Barrier.arrive("users.getByUsername");
					return { data: { id: 12345 } };
				}),
		},
	} as unknown as Octokit;

	const brief: BriefRunner = {
		remoteUrl: "https://github.com/acme/app.git",
		model: TEST_MODEL_SPEC,
		reviewInstructions: "review",
		workInstructions: "work",
		reviewDiff: "git-diff-tool",
		getGitToken: () =>
			tracker.run("brief.getGitToken", async () => {
				await wave1Barrier.arrive("brief.getGitToken");
				return "git-tok";
			}),
		runReviewBrief: async () => {
			throw new Error("not used");
		},
		runWorkBrief: async (workBrief) => {
			pullsGetBeforeBrief = pullsGetCount;
			preBriefWaves = tracker.serialWaves;
			return {
				...workBriefResult(workBrief.briefId, "head-sha"),
				finalText: "No changes needed.",
			};
		},
	};

	const context = makeCodingContext({
		octokit,
		request: prWorkRequest(),
		brief,
	});
	const outcome = await runWorkJob(context);
	assert.equal((outcome.result as { noChanges?: boolean }).noChanges, true);
	assert.deepEqual(
		new Set(wave1Barrier.arrived),
		new Set([
			"pulls.get",
			"issues.listComments",
			"pulls.listReviews",
			"pulls.listReviewComments",
			"users.getByUsername",
			"brief.getGitToken",
		]),
	);
	assert.equal(pullsGetBeforeBrief, 1, "should only call pulls.get once before runWorkBrief");
	assert.equal(preBriefWaves, 1, "pre-brief PR setup should complete in 1 wave");
	assert.equal(pullsGetCount, 2, "should still run post-brief assertPullRequestStillAtHead");
	assert.equal(tracker.totalCalls, 7);
	assert.equal(tracker.serialWaves, 2);
	assert.equal(tracker.maxConcurrent, 6);
});

test("runWorkJob preserves PermanentJobError on closed PR when brief.getGitToken rejects concurrently", async () => {
	const octokit = {
		pulls: {
			get: async () => ({
				data: {
					number: 5,
					title: "Closed PR",
					body: "",
					state: "closed",
					merged: false,
					user: { login: "alice" },
					head: { sha: "head-sha", ref: "feature", repo: { full_name: "acme/app" } },
					base: { ref: "main", sha: "base-sha" },
				},
			}),
		},
		users: {
			getByUsername: async () => ({ data: { id: 12345 } }),
		},
	} as unknown as Octokit;

	const brief: BriefRunner = {
		remoteUrl: "https://github.com/acme/app.git",
		model: TEST_MODEL_SPEC,
		reviewInstructions: "review",
		workInstructions: "work",
		reviewDiff: "git-diff-tool",
		getGitToken: async () => {
			throw new Error("token failed");
		},
		runReviewBrief: async () => {
			throw new Error("not used");
		},
		runWorkBrief: async () => {
			throw new Error("runWorkBrief should not be called");
		},
	};

	const context = makeCodingContext({
		octokit,
		request: prWorkRequest(),
		brief,
	});
	await assert.rejects(
		() => runWorkJob(context),
		(error: unknown) =>
			error instanceof PermanentJobError && /closed or merged/.test(error.message),
	);
});

function makeChangedFilesPage(page: number, count: number) {
	return Array.from({ length: count }, (_, idx) => ({
		filename: `src/file-${(page - 1) * 100 + idx + 1}.ts`,
		status: "modified",
		additions: 1,
		deletions: 0,
	}));
}

function makeLocalBriefRunnerForTest(options: {
	octokit: Octokit;
	workspace: JobWorkspace;
}): LocalBriefRunner {
	const faux = fauxProvider({ models: [{ id: "faux-local" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const model = models.getModel(faux.provider.id, "faux-local")!;
	return new LocalBriefRunner({
		logger: silentLogger(),
		harness: {} as never,
		octokit: options.octokit,
		repoInfo: {
			owner: "acme",
			name: "app",
			fullName: "acme/app",
			defaultBranch: "main",
			archived: false,
		},
		jobId: "job-local-parallel",
		taskId: 1 as never,
		attempt: 1,
		model,
		thinking: null,
		instructions: { work: "Work", review: "Review" },
		toolExtensions: { work: {} as never, review: {} as never },
		workspace: options.workspace,
		context: {} as never,
		remoteUrl: "https://github.com/acme/app.git",
		addEvent: async () => {},
	});
}

const SAMPLE_DIFF = [
	"diff --git a/src/app.ts b/src/app.ts",
	"index 1111111..2222222 100644",
	"--- a/src/app.ts",
	"+++ b/src/app.ts",
	"@@ -1,2 +1,3 @@",
	" export const a = 1;",
	"-export const oldVal = 2;",
	"+export const newVal = 2;",
	"+export const extraVal = 3;",
	"",
].join("\n");

const SAMPLE_PREP_INPUT: ReviewPreparationInput = {
	prNumber: 5,
	baseRef: "main",
	baseSha: "base-sha",
	headRef: "feature",
	headSha: "head-sha-1234567890",
	title: "Add feature",
	body: "PR body",
	author: "alice",
	focus: null,
	inlineContext: null,
	maxFiles: 300,
};

test("runReviewJob overlaps findExistingReview with pulls.listFiles and brief.getGitToken in remote mode", async () => {
	const barrier = createBarrier(3);
	let reactionCreatedAfterReviews = false;
	let listReviewsResolved = false;

	const octokit = {
		pulls: {
			get: async () => ({
				data: {
					number: 5,
					title: "Add feature",
					body: "PR body",
					state: "open",
					merged: false,
					draft: false,
					changed_files: 1,
					user: { login: "alice" },
					head: { sha: "head-sha-1234567890", ref: "feature" },
					base: { ref: "main", sha: "base-sha" },
				},
			}),
			listReviews: async () => {
				await barrier.arrive("pulls.listReviews");
				listReviewsResolved = true;
				return { data: [] };
			},
			listFiles: async () => {
				await barrier.arrive("pulls.listFiles");
				return {
					data: [{ filename: "src/app.ts", status: "modified", additions: 3, deletions: 1 }],
				};
			},
			createReview: async () => ({
				data: { html_url: "https://github.com/acme/app/pull/5#review" },
			}),
		},
		reactions: {
			createForIssue: async () => {
				reactionCreatedAfterReviews = listReviewsResolved;
				return { data: { id: 77 } };
			},
			deleteForIssue: async () => ({ data: {} }),
		},
	} as unknown as Octokit;

	const brief: BriefRunner = {
		remoteUrl: "https://github.com/acme/app.git",
		model: TEST_MODEL_SPEC,
		reviewInstructions: "review",
		workInstructions: "work",
		reviewDiff: "git-diff-tool",
		getGitToken: async () => {
			await barrier.arrive("brief.getGitToken");
			return "git-tok";
		},
		runWorkBrief: async () => {
			throw new Error("not used");
		},
		runReviewBrief: async (reviewBrief) => ({
			...reviewBriefResult(reviewBrief.briefId),
			finalText: "LGTM",
			review: { summary: "LGTM", verdict: "approve", findings: [] },
			diffIndex: { files: [], additions: 0, deletions: 0, truncated: false },
		}),
	};

	const context = makeCodingContext({
		octokit,
		request: autoReviewRequest(),
		brief,
	});
	await runReviewJob(context);
	assert.deepEqual(
		new Set(barrier.arrived),
		new Set(["pulls.listReviews", "pulls.listFiles", "brief.getGitToken"]),
	);
	assert.equal(reactionCreatedAfterReviews, true);
});

test("fetchChangedFiles runs multi-page pulls.listFiles concurrently and self-corrects stale changed_files", async () => {
	// 1. 250 files -> 3 concurrent pages in page order.
	{
		const barrier = createBarrier(3);
		const requestedPages: number[] = [];
		let capturedFilenames: string[] = [];

		const octokit = {
			pulls: {
				get: async () => ({
					data: {
						number: 5,
						title: "Large PR",
						body: "Body",
						state: "open",
						merged: false,
						draft: false,
						changed_files: 250,
						user: { login: "alice" },
						head: { sha: "head-sha-1234567890", ref: "feature" },
						base: { ref: "main", sha: "base-sha" },
					},
				}),
				listReviews: async () => ({ data: [] }),
				listFiles: async ({ page }: { page: number }) => {
					requestedPages.push(page);
					await barrier.arrive(`page-${page}`);
					return { data: makeChangedFilesPage(page, page === 3 ? 50 : 100) };
				},
				createReview: async () => ({
					data: { html_url: "https://github.com/acme/app/pull/5#review" },
				}),
			},
		} as unknown as Octokit;

		const brief: BriefRunner = {
			remoteUrl: "https://github.com/acme/app.git",
			model: TEST_MODEL_SPEC,
			reviewInstructions: "review",
			workInstructions: "work",
			reviewDiff: "git-diff-tool",
			getGitToken: async () => "tok",
			runWorkBrief: async () => {
				throw new Error("not used");
			},
			runReviewBrief: async (reviewBrief) => {
				capturedFilenames = reviewBrief.changedFiles.map((file) => file.filename);
				return {
					...reviewBriefResult(reviewBrief.briefId),
					finalText: "LGTM",
					review: { summary: "LGTM", verdict: "approve", findings: [] },
					diffIndex: { files: [], additions: 0, deletions: 0, truncated: false },
				};
			},
		};

		await runReviewJob(makeCodingContext({ octokit, request: manualReviewRequest(), brief }));
		assert.deepEqual(new Set(barrier.arrived), new Set(["page-1", "page-2", "page-3"]));
		assert.deepEqual(requestedPages.sort((a, b) => a - b), [1, 2, 3]);
		assert.equal(capturedFilenames.length, 250);
		assert.equal(capturedFilenames[0], "src/file-1.ts");
		assert.equal(capturedFilenames[100], "src/file-101.ts");
		assert.equal(capturedFilenames[249], "src/file-250.ts");
	}

	// 2. Boundary self-correction: stale `changed_files` (e.g. 0 or 100 when a push
	// added more files) still fetches all files without silent truncation.
	for (const scenario of [
		{ name: "truly 0 files", expectedCount: 0, actualCount: 0, expectedPages: [1] },
		{ name: "stale 0 files", expectedCount: 0, actualCount: 3, expectedPages: [1] },
		{ name: "exact 100 files", expectedCount: 100, actualCount: 100, expectedPages: [1, 2] },
		{ name: "stale 100 -> 140 files", expectedCount: 100, actualCount: 140, expectedPages: [1, 2] },
		{ name: "exact 150 files", expectedCount: 150, actualCount: 150, expectedPages: [1, 2] },
	]) {
		const requestedPages: number[] = [];
		let capturedCount = -1;

		const octokit = {
			pulls: {
				get: async () => ({
					data: {
						number: 5,
						title: scenario.name,
						body: "Body",
						state: "open",
						merged: false,
						draft: false,
						changed_files: scenario.expectedCount,
						user: { login: "alice" },
						head: { sha: "head-sha-1234567890", ref: "feature" },
						base: { ref: "main", sha: "base-sha" },
					},
				}),
				listReviews: async () => ({ data: [] }),
				listFiles: async ({ page }: { page: number }) => {
					requestedPages.push(page);
					const remaining = Math.max(0, scenario.actualCount - (page - 1) * 100);
					return { data: makeChangedFilesPage(page, Math.min(100, remaining)) };
				},
				createReview: async () => ({
					data: { html_url: "https://github.com/acme/app/pull/5#review" },
				}),
			},
		} as unknown as Octokit;

		const brief: BriefRunner = {
			remoteUrl: "https://github.com/acme/app.git",
			model: TEST_MODEL_SPEC,
			reviewInstructions: "review",
			workInstructions: "work",
			reviewDiff: "git-diff-tool",
			getGitToken: async () => "tok",
			runWorkBrief: async () => {
				throw new Error("not used");
			},
			runReviewBrief: async (reviewBrief) => {
				capturedCount = reviewBrief.changedFiles.length;
				return {
					...reviewBriefResult(reviewBrief.briefId),
					finalText: "LGTM",
					review: { summary: "LGTM", verdict: "approve", findings: [] },
					diffIndex: { files: [], additions: 0, deletions: 0, truncated: false },
				};
			},
		};

		await runReviewJob(makeCodingContext({ octokit, request: manualReviewRequest(), brief }));
		assert.deepEqual(
			requestedPages.sort((a, b) => a - b),
			scenario.expectedPages,
			`Unexpected pages for ${scenario.name}`,
		);
		assert.equal(capturedCount, scenario.actualCount, `Unexpected count for ${scenario.name}`);
	}
});

test("fetchChangedFiles falls back to sequential pagination when changed_files is omitted", async () => {
	let inFlight = 0;
	let maxConcurrent = 0;
	const requestedPages: number[] = [];
	let capturedCount = 0;

	const octokit = {
		pulls: {
			get: async () => ({
				data: {
					number: 5,
					title: "Omitted changed_files",
					body: "Body",
					state: "open",
					merged: false,
					draft: false,
					user: { login: "alice" },
					head: { sha: "head-sha-1234567890", ref: "feature" },
					base: { ref: "main", sha: "base-sha" },
				},
			}),
			listReviews: async () => ({ data: [] }),
			listFiles: async ({ page }: { page: number }) => {
				inFlight += 1;
				maxConcurrent = Math.max(maxConcurrent, inFlight);
				requestedPages.push(page);
				await new Promise((resolve) => setTimeout(resolve, 10));
				inFlight -= 1;
				return { data: makeChangedFilesPage(page, page === 1 ? 100 : 25) };
			},
			createReview: async () => ({
				data: { html_url: "https://github.com/acme/app/pull/5#review" },
			}),
		},
	} as unknown as Octokit;

	const brief: BriefRunner = {
		remoteUrl: "https://github.com/acme/app.git",
		model: TEST_MODEL_SPEC,
		reviewInstructions: "review",
		workInstructions: "work",
		reviewDiff: "git-diff-tool",
		getGitToken: async () => "tok",
		runWorkBrief: async () => {
			throw new Error("not used");
		},
		runReviewBrief: async (reviewBrief) => {
			capturedCount = reviewBrief.changedFiles.length;
			return {
				...reviewBriefResult(reviewBrief.briefId),
				finalText: "LGTM",
				review: { summary: "LGTM", verdict: "approve", findings: [] },
				diffIndex: { files: [], additions: 0, deletions: 0, truncated: false },
			};
		},
	};

	await runReviewJob(makeCodingContext({ octokit, request: manualReviewRequest(), brief }));
	assert.equal(maxConcurrent, 1);
	assert.deepEqual(requestedPages, [1, 2]);
	assert.equal(capturedCount, 125);
});

test("runReviewJob suppresses unhandled rejections, eyes reactions, and prepareReview when findExistingReview finds a duplicate or throws", async () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		// 1. Remote mode duplicate: speculative listFiles and getGitToken reject, no eyes reaction, no unhandled rejection.
		{
			let reactionCreated = false;
			const octokit = {
				pulls: {
					get: async () => ({
						data: {
							number: 5,
							title: "Duplicate PR",
							body: "Body",
							state: "open",
							merged: false,
							draft: false,
							changed_files: 1,
							user: { login: "alice" },
							head: { sha: "head-sha-1234567890", ref: "feature" },
							base: { ref: "main", sha: "base-sha" },
						},
					}),
					listReviews: async () => {
						await new Promise((resolve) => setTimeout(resolve, 10));
						return {
							data: [
								{
									user: { login: "pig[bot]" },
									commit_id: "head-sha-1234567890",
									state: "COMMENTED",
									html_url: "https://github.com/acme/app/pull/5#review-1",
								},
							],
						};
					},
					listFiles: async () => {
						throw new Error("speculative listFiles error");
					},
				},
				reactions: {
					createForIssue: async () => {
						reactionCreated = true;
						return { data: { id: 1 } };
					},
					deleteForIssue: async () => ({ data: {} }),
				},
			} as unknown as Octokit;

			const brief: BriefRunner = {
				remoteUrl: "https://github.com/acme/app.git",
				model: TEST_MODEL_SPEC,
				reviewInstructions: "review",
				workInstructions: "work",
				reviewDiff: "git-diff-tool",
				getGitToken: async () => {
					throw new Error("speculative getGitToken error");
				},
				runWorkBrief: async () => {
					throw new Error("not used");
				},
				runReviewBrief: async () => {
					throw new Error("must not run brief on duplicate");
				},
			};

			const outcome = await runReviewJob(
				makeCodingContext({ octokit, request: autoReviewRequest(), brief }),
			);
			assert.equal(outcome.result?.duplicate, true);
			assert.equal(reactionCreated, false);
		}

		// 2. Local mode duplicate: prepareReview must not run, speculative getGitToken rejection is swallowed.
		{
			let prepareCalled = false;
			let reactionCreated = false;
			const octokit = {
				pulls: {
					get: async () => ({
						data: {
							number: 5,
							title: "Duplicate local PR",
							body: "Body",
							state: "open",
							merged: false,
							draft: false,
							changed_files: 1,
							user: { login: "alice" },
							head: { sha: "head-sha-1234567890", ref: "feature" },
							base: { ref: "main", sha: "base-sha" },
						},
					}),
					listReviews: async () => ({
						data: [
							{
								user: { login: "pig[bot]" },
								commit_id: "head-sha-1234567890",
								state: "APPROVED",
								html_url: "https://github.com/acme/app/pull/5#review-2",
							},
						],
					}),
				},
				reactions: {
					createForIssue: async () => {
						reactionCreated = true;
						return { data: { id: 1 } };
					},
					deleteForIssue: async () => ({ data: {} }),
				},
			} as unknown as Octokit;

			const brief: BriefRunner = {
				remoteUrl: "https://github.com/acme/app.git",
				model: TEST_MODEL_SPEC,
				reviewInstructions: "review",
				workInstructions: "work",
				reviewDiff: "checkout-file",
				getGitToken: async () => {
					throw new Error("speculative local token error");
				},
				prepareReview: async () => {
					prepareCalled = true;
					return { status: "ready", diffTruncated: false };
				},
				runWorkBrief: async () => {
					throw new Error("not used");
				},
				runReviewBrief: async () => {
					throw new Error("must not run brief on duplicate");
				},
			};

			const outcome = await runReviewJob(
				makeCodingContext({ octokit, request: autoReviewRequest(), brief }),
			);
			assert.equal(outcome.result?.duplicate, true);
			assert.equal(prepareCalled, false);
			assert.equal(reactionCreated, false);
		}

		// 3. findExistingReview rejects while speculative calls also reject -> no unhandled rejections.
		{
			const octokit = {
				pulls: {
					get: async () => ({
						data: {
							number: 5,
							title: "Failing listReviews",
							body: "Body",
							state: "open",
							merged: false,
							draft: false,
							changed_files: 1,
							user: { login: "alice" },
							head: { sha: "head-sha-1234567890", ref: "feature" },
							base: { ref: "main", sha: "base-sha" },
						},
					}),
					listReviews: async () => {
						await new Promise((resolve) => setTimeout(resolve, 10));
						throw new Error("listReviews boom");
					},
					listFiles: async () => {
						throw new Error("speculative listFiles boom");
					},
				},
			} as unknown as Octokit;

			const brief: BriefRunner = {
				remoteUrl: "https://github.com/acme/app.git",
				model: TEST_MODEL_SPEC,
				reviewInstructions: "review",
				workInstructions: "work",
				reviewDiff: "git-diff-tool",
				getGitToken: async () => {
					throw new Error("speculative token boom");
				},
				runWorkBrief: async () => {
					throw new Error("not used");
				},
				runReviewBrief: async () => {
					throw new Error("not used");
				},
			};

			await assert.rejects(
				() => runReviewJob(makeCodingContext({ octokit, request: autoReviewRequest(), brief })),
				/listReviews boom/,
			);
		}

		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

test("LocalBriefRunner.prepareReview overlaps fetchPullRequestDiff with workspace.prepareCheckout", async () => {
	const barrier = createBarrier(2);
	const written = new Map<string, string>();
	const workspace = {
		prepareCheckout: async () => {
			await barrier.arrive("workspace.prepareCheckout");
			return { repoDir: "/tmp/fake-repo", baseSha: "base-sha" };
		},
		removePath: async () => {},
		writeFile: async (path: string, content: string) => {
			written.set(path, content);
		},
		readTextFile: async (path: string) => written.get(path) ?? null,
	} as unknown as JobWorkspace;

	const octokit = {
		request: async () => {
			await barrier.arrive("fetchPullRequestDiff");
			return { data: SAMPLE_DIFF };
		},
	} as unknown as Octokit;

	const runner = makeLocalBriefRunnerForTest({ octokit, workspace });
	const prep = await runner.prepareReview(SAMPLE_PREP_INPUT);

	assert.deepEqual(
		new Set(barrier.arrived),
		new Set(["fetchPullRequestDiff", "workspace.prepareCheckout"]),
	);
	assert.equal(prep.status, "ready");
	assert.equal(prep.changedFiles?.length, 1);
	assert.ok(written.has(".pig/context/pr.diff"));
	assert.ok(written.has(".pig/context/pr.json"));
});

test("LocalBriefRunner.prepareReview handles diff errors, diff_too_large, and checkout errors cleanly after both settle", async () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		// 1. Diff fetch rejects while checkout settles later (and even rejects): rethrows diff error after checkout settles.
		{
			let checkoutSettled = false;
			let wroteFiles = false;
			const workspace = {
				prepareCheckout: async () => {
					await new Promise((resolve) => setTimeout(resolve, 15));
					checkoutSettled = true;
					throw new Error("checkout secondary error");
				},
				removePath: async () => {},
				writeFile: async () => {
					wroteFiles = true;
				},
			} as unknown as JobWorkspace;

			const octokit = {
				request: async () => {
					throw new Error("diff fetch boom");
				},
			} as unknown as Octokit;

			const runner = makeLocalBriefRunnerForTest({ octokit, workspace });
			await assert.rejects(() => runner.prepareReview(SAMPLE_PREP_INPUT), /diff fetch boom/);
			assert.equal(checkoutSettled, true);
			assert.equal(wroteFiles, false);
		}

		// 2. Oversized diff (> 5 MiB): waits for checkout to settle, returns diff_too_large, writes no context files.
		{
			let checkoutSettled = false;
			let wroteFiles = false;
			const workspace = {
				prepareCheckout: async () => {
					await new Promise((resolve) => setTimeout(resolve, 15));
					checkoutSettled = true;
					return { repoDir: "/tmp/fake-repo", baseSha: "base-sha" };
				},
				removePath: async () => {},
				writeFile: async () => {
					wroteFiles = true;
				},
			} as unknown as JobWorkspace;

			const oversizedDiff = "a".repeat(5 * 1024 * 1024 + 1);
			const octokit = {
				request: async () => ({ data: oversizedDiff }),
			} as unknown as Octokit;

			const runner = makeLocalBriefRunnerForTest({ octokit, workspace });
			const prep = await runner.prepareReview(SAMPLE_PREP_INPUT);
			assert.deepEqual(prep, { status: "diff_too_large" });
			assert.equal(checkoutSettled, true);
			assert.equal(wroteFiles, false);
		}

		// 3. Diff succeeds, checkout fails: rethrows checkout error.
		{
			const workspace = {
				prepareCheckout: async () => {
					throw new Error("git checkout failed");
				},
				removePath: async () => {},
				writeFile: async () => {},
			} as unknown as JobWorkspace;

			const octokit = {
				request: async () => ({ data: SAMPLE_DIFF }),
			} as unknown as Octokit;

			const runner = makeLocalBriefRunnerForTest({ octokit, workspace });
			await assert.rejects(() => runner.prepareReview(SAMPLE_PREP_INPUT), /git checkout failed/);
		}

		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

test("simulated waves: remote review setup uses 2 waves for 10-file and 150-file PRs, 3 waves for 250-file/150-review PR, and 1 wave in local prepareReview", async () => {
	// Helper for remote runReviewJob pre-brief wave measurement.
	async function measureRemoteReviewWaves(options: {
		changedFiles: number;
		reviewCount: number;
	}) {
		const tracker = createWaveTracker(15);
		const listFilePages: number[] = [];
		const octokit = {
			pulls: {
				get: () =>
					tracker.run("pulls.get", () => ({
						data: {
							number: 5,
							title: "PR",
							body: "Body",
							state: "open",
							merged: false,
							draft: false,
							changed_files: options.changedFiles,
							user: { login: "alice" },
							head: { sha: "head-sha-1234567890", ref: "feature" },
							base: { ref: "main", sha: "base-sha" },
						},
					})),
				listReviews: ({ page }: { page: number }) =>
					tracker.run(`pulls.listReviews:p${page}`, () => {
						const remaining = Math.max(0, options.reviewCount - (page - 1) * 100);
						const count = Math.min(100, remaining);
						return {
							data: Array.from({ length: count }, (_, idx) => ({
								user: { login: "reviewer" },
								commit_id: `other-sha-${idx}`,
								state: "COMMENTED",
								html_url: "https://github.com/acme/app/pull/5#review",
							})),
						};
					}),
				listFiles: ({ page }: { page: number }) =>
					tracker.run(`pulls.listFiles:p${page}`, () => {
						listFilePages.push(page);
						const remaining = Math.max(0, options.changedFiles - (page - 1) * 100);
						return { data: makeChangedFilesPage(page, Math.min(100, remaining)) };
					}),
				createReview: async () => ({
					data: { html_url: "https://github.com/acme/app/pull/5#review" },
				}),
			},
		} as unknown as Octokit;

		let preBriefWaves = 0;
		let preBriefMaxConcurrent = 0;
		const brief: BriefRunner = {
			remoteUrl: "https://github.com/acme/app.git",
			model: TEST_MODEL_SPEC,
			reviewInstructions: "review",
			workInstructions: "work",
			reviewDiff: "git-diff-tool",
			getGitToken: () => tracker.run("brief.getGitToken", () => "git-tok"),
			runWorkBrief: async () => {
				throw new Error("not used");
			},
			runReviewBrief: async (reviewBrief) => {
				preBriefWaves = tracker.serialWaves;
				preBriefMaxConcurrent = tracker.maxConcurrent;
				return {
					...reviewBriefResult(reviewBrief.briefId),
					finalText: "LGTM",
					review: { summary: "LGTM", verdict: "approve", findings: [] },
					diffIndex: { files: [], additions: 0, deletions: 0, truncated: false },
				};
			},
		};

		await runReviewJob(makeCodingContext({ octokit, request: manualReviewRequest(), brief }));
		return { preBriefWaves, preBriefMaxConcurrent, listFilePages };
	}

	// 1. 10-file PR: 2 waves (pulls.get -> listReviews + listFiles + getGitToken).
	const small = await measureRemoteReviewWaves({ changedFiles: 10, reviewCount: 0 });
	assert.equal(
		small.preBriefWaves,
		2,
		`Expected 2 pre-brief waves for 10-file PR, got ${small.preBriefWaves}`,
	);
	assert.ok(small.preBriefMaxConcurrent >= 3);

	// 2. 150-file PR: 2 waves with 2 concurrent listFiles pages (no page 3 since page 2 < 100).
	const medium = await measureRemoteReviewWaves({ changedFiles: 150, reviewCount: 0 });
	assert.equal(
		medium.preBriefWaves,
		2,
		`Expected 2 pre-brief waves for 150-file PR, got ${medium.preBriefWaves}`,
	);
	assert.deepEqual(medium.listFilePages.sort((a, b) => a - b), [1, 2]);
	assert.ok(medium.preBriefMaxConcurrent >= 4);

	// 3. 250-file & 150-review PR: at most 3 waves (vs 6 sequentially):
	// pulls.get -> (listReviews p1 + listFiles p1..p3 + getGitToken) -> listReviews p2.
	const large = await measureRemoteReviewWaves({ changedFiles: 250, reviewCount: 150 });
	assert.ok(
		large.preBriefWaves <= 3,
		`Expected at most 3 pre-brief waves for 250-file/150-review PR, got ${large.preBriefWaves}`,
	);
	assert.deepEqual(large.listFilePages.sort((a, b) => a - b), [1, 2, 3]);
	assert.ok(
		large.preBriefMaxConcurrent >= 5,
		`Expected at least 5 concurrent calls (listReviews p1 + 3 listFiles pages + getGitToken), got ${large.preBriefMaxConcurrent}`,
	);

	// 4. LocalBriefRunner.prepareReview: 1 wave (diff download + prepareCheckout overlap).
	const localTracker = createWaveTracker(15);
	const workspace = {
		prepareCheckout: () =>
			localTracker.run("workspace.prepareCheckout", () => ({
				repoDir: "/tmp/fake-repo",
				baseSha: "base-sha",
			})),
		removePath: async () => {},
		writeFile: async () => {},
	} as unknown as JobWorkspace;
	const localOctokit = {
		request: () => localTracker.run("fetchPullRequestDiff", () => ({ data: SAMPLE_DIFF })),
	} as unknown as Octokit;

	const runner = makeLocalBriefRunnerForTest({ octokit: localOctokit, workspace });
	const prep = await runner.prepareReview(SAMPLE_PREP_INPUT);
	assert.equal(prep.status, "ready");
	assert.equal(
		localTracker.serialWaves,
		1,
		`Expected 1 wave for LocalBriefRunner.prepareReview, got ${localTracker.serialWaves}`,
	);
	assert.equal(localTracker.maxConcurrent, 2);
});

test("authorizeRepository reuses cached RepositoryInfo across warm jobs and refreshes after expiry or failure", async () => {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-repo-cache-"));
	let now = 1_000_000;
	let reposGetCalls = 0;
	let failNextReposGet = false;
	let currentDefaultBranch = "main";
	const configLoaderSeenRepos: Array<{ fullName: string; defaultBranch: string }> = [];

	const octokit = {
		repos: {
			get: async () => {
				reposGetCalls += 1;
				if (failNextReposGet) {
					failNextReposGet = false;
					throw httpError(502);
				}
				return {
					data: {
						full_name: "acme/app",
						default_branch: currentDefaultBranch,
						archived: false,
					},
				};
			},
			getContent: async () => {
				throw httpError(404);
			},
			getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }),
		},
		issues: {
			createComment: async () => ({ data: { id: 1 } }),
			updateComment: async () => ({ data: { id: 1 } }),
		},
	} as unknown as Octokit;

	const logger = silentLogger();
	const configLoader = new RepoConfigLoader(30, logger);
	const originalConfigGet = configLoader.get.bind(configLoader);
	configLoader.get = async (client, repo) => {
		configLoaderSeenRepos.push({ fullName: repo.fullName, defaultBranch: repo.defaultBranch });
		return originalConfigGet(client, repo, now);
	};
	const repoMetadataLoader = new RepoMetadataLoader({ ttlMs: 5 * 60 * 1000, now: () => now });

	const registry = createRegistry();
	registry.install(WorkTools);
	registry.install(ReviewTools);
	const models = createModels();
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("No changes needed.")]);
	models.setProvider(faux.provider);

	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: { extensions: [] },
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspaceRoot }),
		},
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const jobTask = createJobTask({
			config: baseConfig(workspaceRoot),
			logger,
			clients: { app: octokit, installation: () => octokit },
			configLoader,
			repoMetadataLoader,
			models,
			harness,
			cancelRepoJobs: async () => ({ cancelled: 0, running: 0 }),
			coding: { kind: "none" },
		});
		registry.install({ name: "pig.jobs", tasks: [jobTask] });
		harness.resume();

		const runHelp = async () => {
			const input: JobTaskInput = {
				installationId: 42,
				repo: "acme/app",
				request: helpRequest(),
				idempotencyKey: `cache-${Math.random()}`,
				maxAttempts: 1,
				previousTaskId: null,
				createdAt: now,
			};
			const taskId = (await harness.commit(
				(tx) =>
					tx.createTask(jobTask, input, {
						ownership: { kind: "conversation" },
						conversationId: root.id,
					}),
				BACKGROUND_CONTEXT,
			)) as TaskId<JobTaskResult>;
			return harness.waitForTask(taskId, BACKGROUND_CONTEXT);
		};

		// 1. Cold job fetches repository metadata once.
		const first = await runHelp();
		assert.equal(first.state.outcome?.status, "completed");
		assert.equal(reposGetCalls, 1);
		assert.deepEqual(configLoaderSeenRepos[0], { fullName: "acme/app", defaultBranch: "main" });

		// 2. Warm job within 5-minute TTL issues zero GET /repos calls and passes cached RepositoryInfo to configLoader.get.
		now += 4 * 60 * 1000;
		const second = await runHelp();
		assert.equal(second.state.outcome?.status, "completed");
		assert.equal(reposGetCalls, 1);
		assert.deepEqual(configLoaderSeenRepos[1], { fullName: "acme/app", defaultBranch: "main" });

		// 3. After TTL expires, a failed repos.get is not cached and the following job refreshes metadata.
		now += 60 * 1000;
		failNextReposGet = true;
		currentDefaultBranch = "trunk";
		const failed = await runHelp();
		assert.equal(failed.state.outcome?.status, "failed");
		assert.equal(reposGetCalls, 2);

		const refreshed = await runHelp();
		assert.equal(refreshed.state.outcome?.status, "completed");
		assert.equal(reposGetCalls, 3);
		assert.deepEqual(configLoaderSeenRepos[2], { fullName: "acme/app", defaultBranch: "trunk" });
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});

test("simulated waves: warm auto-review uses 2 waves and 15 calls per 5-review burst; PR work uses 4 waves cold and 3 waves warm", async () => {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-warm-waves-"));
	const logger = silentLogger();
	const registry = createRegistry();
	registry.install(WorkTools);
	registry.install(ReviewTools);
	const models = createModels();
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("No changes needed.")]);
	models.setProvider(faux.provider);

	let activeTracker = createWaveTracker(15);
	let preBriefWaves = 0;
	let preBriefCalls = 0;
	let currentHeadSha = "head-sha-1234567890";

	const octokit = {
		request: () =>
			activeTracker.run("app.getInstallationToken", () => ({
				data: { token: "tok", expires_at: new Date(Date.now() + 60 * 60_000).toISOString() },
			})),
		repos: {
			get: () =>
				activeTracker.run("repos.get", () => ({
					data: { full_name: "acme/app", default_branch: "main", archived: false },
				})),
			getContent: () =>
				activeTracker.run("repos.getContent", () => {
					throw httpError(404);
				}),
			getCollaboratorPermissionLevel: () =>
				activeTracker.run("repos.getCollaboratorPermissionLevel", () => ({
					data: { permission: "write" },
				})),
		},
		issues: {
			createComment: () => activeTracker.run("issues.createComment", () => ({ data: { id: 1 } })),
			updateComment: async () => ({ data: { id: 1 } }),
			listComments: () => activeTracker.run("issues.listComments", () => ({ data: [] })),
		},
		pulls: {
			get: () =>
				activeTracker.run("pulls.get", () => ({
					data: {
						number: 5,
						title: "Add feature",
						body: "Body",
						state: "open",
						merged: false,
						draft: false,
						changed_files: 1,
						user: { login: "alice" },
						head: { sha: currentHeadSha, ref: "feature", repo: { full_name: "acme/app" } },
						base: { ref: "main", sha: "base-sha" },
					},
				})),
			listReviews: () => activeTracker.run("pulls.listReviews", () => ({ data: [] })),
			listReviewComments: () => activeTracker.run("pulls.listReviewComments", () => ({ data: [] })),
			listFiles: () =>
				activeTracker.run("pulls.listFiles", () => ({
					data: [{ filename: "src/app.ts", status: "modified", additions: 1, deletions: 0 }],
				})),
			createReview: async () => ({
				data: { html_url: "https://github.com/acme/app/pull/5#review" },
			}),
		},
		reactions: {
			createForIssue: async () => ({ data: { id: 55 } }),
			deleteForIssue: async () => ({ data: {} }),
		},
		users: {
			getByUsername: () => activeTracker.run("users.getByUsername", () => ({ data: { id: 12345 } })),
		},
	} as unknown as Octokit;

	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: { extensions: [] },
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspaceRoot }),
		},
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const jobTask = createJobTask({
			config: baseConfig(workspaceRoot),
			logger,
			clients: { app: octokit, installation: () => octokit },
			configLoader: new RepoConfigLoader(30, logger),
			repoMetadataLoader: new RepoMetadataLoader(),
			models,
			harness,
			cancelRepoJobs: async () => ({ cancelled: 0, running: 0 }),
			coding: {
				kind: "remote",
				transport: {
					runBrief: async (brief) => {
						preBriefWaves = activeTracker.serialWaves;
						preBriefCalls = activeTracker.totalCalls;
						if (brief.kind === "review") {
							return {
								...reviewBriefResult(brief.briefId),
								finalText: "LGTM",
								review: { summary: "LGTM", verdict: "approve", findings: [] },
								diffIndex: { files: [], additions: 0, deletions: 0, truncated: false },
							};
						}
						return {
							...workBriefResult(brief.briefId, "head-sha-1234567890"),
							finalText: "No changes needed.",
						};
					},
					cancelBrief: async () => undefined,
				},
			},
		});
		registry.install({ name: "pig.jobs", tasks: [jobTask] });
		harness.resume();

		const runJob = async (request: JobRequest) => {
			activeTracker = createWaveTracker(15);
			preBriefWaves = 0;
			preBriefCalls = 0;
			const input: JobTaskInput = {
				installationId: 42,
				repo: "acme/app",
				request,
				idempotencyKey: `waves-${Math.random()}`,
				maxAttempts: 1,
				previousTaskId: null,
				createdAt: Date.now(),
			};
			const taskId = (await harness.commit(
				(tx) =>
					tx.createTask(jobTask, input, {
						ownership: { kind: "conversation" },
						conversationId: root.id,
					}),
				BACKGROUND_CONTEXT,
			)) as TaskId<JobTaskResult>;
			const record = await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
			assert.equal(record.state.outcome?.status, "completed");
			return { preBriefWaves, preBriefCalls };
		};

		// 1. Cold PR work job: 4 pre-brief waves (repos.get+perm -> getContent -> ack -> pulls.get+3 lists+user+token).
		const coldPrWork = await runJob(prWorkRequest());
		assert.equal(coldPrWork.preBriefWaves, 4, "cold PR work job should complete setup in 4 waves");

		// 2. Warm PR work job: 3 pre-brief waves (perm -> ack -> pulls.get+3 lists).
		const warmPrWork = await runJob(prWorkRequest());
		assert.equal(warmPrWork.preBriefWaves, 3, "warm PR work job should complete setup in 3 waves");

		// 3. 5-review warm burst: 2 waves each, 3 pre-brief GitHub API calls each (15 total vs 20 uncached).
		let burstCalls = 0;
		for (let i = 0; i < 5; i += 1) {
			currentHeadSha = `head-sha-${i}`;
			const warmReview = await runJob(autoReviewRequest(currentHeadSha));
			assert.equal(warmReview.preBriefWaves, 2, `warm auto-review #${i + 1} should complete setup in 2 waves`);
			burstCalls += warmReview.preBriefCalls;
		}
		assert.equal(burstCalls, 15, "5-review warm burst should issue 15 pre-brief GitHub API calls");
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});
