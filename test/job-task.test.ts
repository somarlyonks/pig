import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { GitHubClient as Octokit } from "../src/github/app.ts";
import {
	createRegistry,
	defineTask,
	Harness,
	MemoryStorage,
	type TaskId,
} from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { AppConfig } from "../src/config.ts";
import type { GitHubClients } from "../src/github/app.ts";
import { RepoConfigLoader } from "../src/github/repo-config.ts";
import { runGit } from "../src/git.ts";
import { JobDoc, PoolSlotSignal, RepoDoc, type RepoDocValue } from "../src/durable/docs.ts";
import {
	MAX_POOL_WAIT_BACKSTOP_MS,
	POOL_WAIT_BACKSTOP_MS,
	enqueuePoolWaiter,
	getPoolWaiters,
	poolWaitBackstopMs,
	releaseTaskScheduling,
	removePoolWaiter,
	setPoolSlots,
	setPoolWaiters,
} from "../src/durable/schedule.ts";
import {
	createJobTask,
	type JobTaskInput,
	type JobTaskResult,
} from "../src/durable/job-task.ts";
import { WorkTools, ReviewTools } from "../src/durable/tools.ts";
import { resolveBotCommitAuthor, runWorkJob } from "../src/jobs/handlers/work.ts";
import type { CodingJobContext } from "../src/jobs/context.ts";
import { PermanentJobError } from "../src/jobs/errors.ts";
import type { JobRequest, WorkJobRequest } from "../src/jobs/types.ts";
import { createLocalBriefRunner } from "../src/durable/local-brief.ts";
import { createLocalWorkspace } from "../src/durable/local-workspace.ts";
import { createCodingHostAdapter } from "../src/durable/coding-host.ts";
import { runDurableAgent } from "../src/durable/agent.ts";
import type { PromptCacheMetrics } from "../src/durable/prompt-cache.ts";
import type { JobWorkspace } from "../src/durable/workspace.ts";
import { createPigRuntime } from "../src/durable/runtime.ts";
import type { RunnerBriefTransport } from "../src/durable/outbound-runner.ts";
import {
	workBriefResult,
	type RunnerBriefRequest,
	type RunnerBriefResult,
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

const REPO = {
	full_name: "acme/app",
	default_branch: "main",
	archived: false,
};

function httpError(status: number): Error & { status: number } {
	return Object.assign(new Error(`HTTP ${status}`), { status });
}

interface FakeState {
	comments: Map<number, string>;
	nextCommentId: number;
	permission: string | null;
	configYaml: string | null;
	repoFailure: number | null;
	issueState: string;
	pullRequests: {
		head: string;
		base: string;
		title: string;
		body: string;
		draft?: boolean;
	}[];
	pullRequest: {
		number: number;
		title: string;
		body: string;
		state: string;
		merged: boolean;
		user: { login: string };
		head: { sha: string; ref: string; repo?: { full_name: string } };
		base: { ref: string };
	};
	createdIssues: { number: number; title: string; body: string }[];
	commentIssues: Map<number, number>;
	diff: string;
	files: { filename: string; status: string; additions: number; deletions: number }[];
	reviews: {
		html_url: string;
		commit_id: string;
		state: string;
		user: { login: string };
	}[];
	reviewRequests: {
		event: string;
		body: string;
		comments: { path: string; line: number; side: string; body: string }[];
		commit_id: string;
	}[];
	pulls: {
		number: number;
		title: string;
		merged_at: string;
		updated_at: string;
		base: { ref: string };
		user: { login: string };
		labels: { name: string }[];
	}[];
	reactions: { issue_number: number; content: string }[];
	deletedReactions: { issue_number: number; reaction_id: number }[];
}

function fakeOctokit(state: FakeState): Octokit {
	return {
		request: async (route: string) => {
			if (route.startsWith("GET /repos/") && route.endsWith("/pulls/{pull_number}")) {
				return { data: state.diff };
			}
			return {
				data: {
					token: "fake-installation-token",
					expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
				},
			};
		},
		paginate: async (method: (params: unknown) => Promise<{ data: unknown[] }>, params: unknown) =>
			(await method(params)).data,
		repos: {
			get: async () => {
				if (state.repoFailure !== null) throw httpError(state.repoFailure);
				return { data: REPO };
			},
			getContent: async () => {
				if (state.configYaml === null) throw httpError(404);
				return {
					data: {
						type: "file",
						content: Buffer.from(state.configYaml, "utf8").toString("base64"),
					},
				};
			},
			getCollaboratorPermissionLevel: async () => {
				if (state.permission === null) throw httpError(404);
				return { data: { permission: state.permission } };
			},
			getBranch: async () => ({ data: { commit: { sha: "head-sha" } } }),
		},
		issues: {
			get: async (parameters: { issue_number: number }) => {
				const created = state.createdIssues.find(
					(issue) => issue.number === parameters.issue_number,
				);
				return {
					data: created
						? {
								number: created.number,
								title: created.title,
								body: created.body,
								state: "open",
								user: { login: "pig[bot]" },
							}
						: {
								number: 7,
								title: "An issue",
								body: "Please add a file.",
								state: state.issueState,
								user: { login: "alice" },
							},
				};
			},
			create: async (parameters: { title: string; body: string }) => {
				const number = 70 + state.createdIssues.length;
				state.createdIssues.push({
					number,
					title: parameters.title,
					body: parameters.body,
				});
				return {
					data: {
						number,
						html_url: `https://github.com/acme/app/issues/${number}`,
						title: parameters.title,
						body: parameters.body,
						state: "open",
						user: { login: "pig[bot]" },
					},
				};
			},
			listForRepo: async () => ({
				data: state.createdIssues.map((issue) => ({
					number: issue.number,
					title: issue.title,
					body: issue.body,
					state: "open",
					user: { login: "pig[bot]" },
				})),
			}),
			listComments: async () => ({ data: [] }),
			createComment: async (parameters: { body: string; issue_number: number }) => {
				const id = state.nextCommentId++;
				state.comments.set(id, parameters.body);
				state.commentIssues.set(id, parameters.issue_number);
				return { data: { id } };
			},
			updateComment: async (parameters: { comment_id: number; body: string }) => {
				state.comments.set(parameters.comment_id, parameters.body);
				return { data: { id: parameters.comment_id } };
			},
		},
		pulls: {
			list: async (parameters: { page?: number }) => ({
				data: parameters.page === 1 || parameters.page === undefined ? state.pulls : [],
			}),
			get: async () => ({ data: state.pullRequest }),
			create: async (parameters: {
				head: string;
				base: string;
				title: string;
				body: string;
				draft?: boolean;
			}) => {
				state.pullRequests.push(parameters);
				return {
					data: {
						html_url: "https://github.com/acme/app/pull/99",
						number: 99,
					},
				};
			},
			update: async (parameters: { head: string; base: string; title: string; body: string }) => {
				state.pullRequests.push(parameters);
				return {
					data: {
						html_url: "https://github.com/acme/app/pull/99",
						number: 99,
					},
				};
			},
			listFiles: async (parameters: { page: number }) => ({
				data: parameters.page === 1 ? state.files : [],
			}),
			listReviews: async () => ({ data: state.reviews }),
			listReviewComments: async () => ({ data: [] }),
			createReview: async (parameters: {
				event: string;
				body: string;
				comments: { path: string; line: number; side: string; body: string }[];
				commit_id: string;
			}) => {
				state.reviewRequests.push(parameters);
				const review = {
					html_url: "https://github.com/acme/app/pull/5#review",
					commit_id: parameters.commit_id,
					state: parameters.event,
					user: { login: "pig[bot]" },
				};
				state.reviews.push(review);
				return { data: review };
			},
		},
		users: {
			getByUsername: async (parameters: { username: string }) => ({
				data: { id: 987654321, login: parameters.username, type: "Bot" },
			}),
		},
		reactions: {
			createForIssue: async (parameters: { issue_number: number; content: string }) => {
				state.reactions.push({
					issue_number: parameters.issue_number,
					content: parameters.content,
				});
				return { data: { id: state.reactions.length, content: parameters.content } };
			},
			deleteForIssue: async (parameters: { issue_number: number; reaction_id: number }) => {
				state.deletedReactions.push({
					issue_number: parameters.issue_number,
					reaction_id: parameters.reaction_id,
				});
				return { data: {} };
			},
		},
	} as unknown as Octokit;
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

const Sleeper = defineTask<Record<string, never>, { phase: "wait" | "done" }, null>({
	name: "probe.sleeper",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: (_task, runtime, context) =>
			runtime.sleepUntil(Date.now() + 60_000, { phase: "done" }, context),
		done: (_task, runtime, context) =>
			runtime.commit(
				() => ({ status: "terminal", outcome: { status: "completed", result: null } }),
				context,
			),
	},
	abort: (_task, runtime, context) =>
		runtime.commit(
			() => ({ status: "terminal", outcome: { status: "aborted" } }),
			context,
		),
});

interface HarnessOptions {
	permission?: string | null;
	configYaml?: string | null;
	repoFailure?: number | null;
	remoteUrl?: string;
	responses?: ReturnType<typeof fauxAssistantMessage>[];
	decisionModel?: string;
	decisionFetch?: typeof globalThis.fetch;
	cancelRepoJobs?: () => Promise<{ cancelled: number; running: number }>;
	/** Defaults to true; false registers a task with no brief runner to code with. */
	codingHost?: boolean;
	/** Defaults to true; false leaves the harness with no model to resolve. */
	models?: boolean;
}

interface TestHarness {
	harness: Harness;
	state: FakeState;
	workspaceRoot: string;
	run(
		request: JobRequest,
		options?: { maxAttempts?: number; previousTaskId?: number | null; repo?: string },
	): Promise<TaskId<JobTaskResult>>;
	sleeper(): Promise<TaskId<null>>;
	close(): Promise<void>;
}

async function setup(options: HarnessOptions = {}): Promise<TestHarness> {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-job-"));
	const state: FakeState = {
		comments: new Map(),
		nextCommentId: 500,
		permission: options.permission === undefined ? "write" : options.permission,
		configYaml: options.configYaml ?? null,
		repoFailure: options.repoFailure ?? null,
		issueState: "open",
		pullRequests: [],
		pullRequest: {
			number: 5,
			title: "Add app",
			body: "Adds an app.",
			state: "open",
			merged: false,
			user: { login: "alice" },
			head: { sha: "feature-sha", ref: "feature" },
			base: { ref: "main" },
		},
		diff: "",
		files: [],
		reviews: [],
		reviewRequests: [],
		pulls: [],
		reactions: [],
		deletedReactions: [],
		createdIssues: [],
		commentIssues: new Map(),
	};
	const logger = silentLogger();
	const config = baseConfig(workspaceRoot);
	if (options.decisionModel) {
		config.decisionModel = options.decisionModel;
		config.modelGateway = {
			baseUrl: "https://gateway.example.com/v1",
			apiKey: "sk-test-gateway",
			models: [
				{
					id: "subq/subq-snap-1.3",
					alias: null,
					name: null,
					reasoning: null,
					input: null,
					contextWindow: null,
					maxTokens: null,
					cost: null,
				},
			],
		};
	}
	const octokit = fakeOctokit(state);
	const clients: GitHubClients = {
		app: octokit,
		installation: () => octokit,
	};
	const registry = createRegistry();
	registry.install(WorkTools);
	registry.install(ReviewTools);
	registry.install({ name: "probe", tasks: [Sleeper] });
	const models = createModels();
	if (options.models !== false) {
		const faux = fauxProvider({ models: [{ id: "faux-1" }] });
		faux.setResponses(options.responses ?? [fauxAssistantMessage("No changes needed.")]);
		models.setProvider(faux.provider);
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
	const root = await harness.root(BACKGROUND_CONTEXT);
	const jobTask = createJobTask({
		config,
		logger,
		clients,
		configLoader: new RepoConfigLoader(30, logger),
		models,
		harness,
		cancelRepoJobs:
			options.cancelRepoJobs ?? (async () => ({ cancelled: 0, running: 0 })),
		...(options.decisionFetch ? { decisionFetch: options.decisionFetch } : {}),
		coding:
			options.codingHost === false
				? { kind: "none" }
				: {
						kind: "local",
						workspaceFactory: (workspaceOptions) =>
							createLocalWorkspace({
								...workspaceOptions,
								...(options.remoteUrl
									? { remoteUrlForRepo: () => options.remoteUrl! }
									: {}),
							}),
						toolExtensions: { work: WorkTools, review: ReviewTools },
						briefRunnerFactory: createLocalBriefRunner,
						env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspaceRoot }),
					},
	});
	registry.install({ name: "pig.jobs", tasks: [jobTask] });
	harness.resume();

	const run: TestHarness["run"] = async (request, runOptions = {}) => {
		const input: JobTaskInput = {
			installationId: 42,
			repo: runOptions.repo ?? REPO.full_name,
			request,
			idempotencyKey: `test-${Math.random()}`,
			maxAttempts: runOptions.maxAttempts ?? 1,
			previousTaskId: runOptions.previousTaskId ?? null,
			createdAt: Date.now(),
		};
		return harness.commit(
			(tx) =>
				tx.createTask(jobTask, input, {
					ownership: { kind: "conversation" },
					conversationId: root.id,
				}),
			BACKGROUND_CONTEXT,
		) as Promise<TaskId<JobTaskResult>>;
	};

	return {
		harness,
		state,
		workspaceRoot,
		run,
		sleeper: () =>
			harness.commit(
				(tx) =>
					tx.createTask(
						Sleeper,
						{},
						{ ownership: { kind: "conversation" }, conversationId: root.id },
					),
				BACKGROUND_CONTEXT,
			),
		close: async () => {
			await harness.close(BACKGROUND_CONTEXT);
			rmSync(workspaceRoot, { recursive: true, force: true });
		},
	};
}

async function waitForTaskState(
	harness: Harness,
	taskId: TaskId,
	predicate: (record: NonNullable<Awaited<ReturnType<Harness["getTask"]>>>) => boolean,
	timeoutMs = 10_000,
): Promise<NonNullable<Awaited<ReturnType<Harness["getTask"]>>>> {
	const started = Date.now();
	let last: unknown = null;
	while (Date.now() - started < timeoutMs) {
		const record = await harness.getTask(taskId, BACKGROUND_CONTEXT);
		if (record) {
			last = record.state;
			if (predicate(record)) return record;
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Task did not reach the expected state: ${JSON.stringify(last)}`);
}

function workRequest(instructions = "Add a file"): JobRequest {
	return {
		kind: "work",
		target: "new",
		origin: "github",
		instructions,
		actor: "alice",
		source: { type: "issue", number: 7, title: "An issue" },
		trigger: {
			commentId: 1001,
			commentBody: `@pig ${instructions}`,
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

test("runs a control job, persists state, and posts one progress comment", async () => {
	const app = await setup();
	try {
		const id = await app.run(helpRequest());
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.status, "terminal");
		assert.equal(record.state.outcome.status, "completed");
		const doc = await app.harness.snapshot(JobDoc, String(id), BACKGROUND_CONTEXT);
		assert.equal(doc?.status, "succeeded");
		assert.equal(typeof doc?.progressCommentId, "number");
		assert.equal(app.state.comments.size, 1);
		assert.match([...app.state.comments.values()][0] ?? "", /Pi-durable In GitHub/);
	} finally {
		await app.close();
	}
});

test("answers a coding request with a notice when the task has no coding host", async () => {
	const app = await setup({ codingHost: false, models: false });
	try {
		const id = await app.run(workRequest());
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.status, "terminal");
		const outcome = record.state.outcome;
		assert.equal(outcome.status, "completed");
		assert.deepEqual(outcome.status === "completed" ? outcome.result : null, {
			summary: "Coding command needs an execution host",
			result: { needsCodingHost: true, intent: "work" },
		});
		const doc = await app.harness.snapshot(JobDoc, String(id), BACKGROUND_CONTEXT);
		assert.equal(doc?.status, "succeeded");
		// A host that cannot code answers with a notice instead of failing on the
		// model resolution a coding attempt would need.
		assert.equal(doc?.error, null);
		assert.match([...app.state.comments.values()].join("\n"), /no coding execution host/);
	} finally {
		await app.close();
	}
});

test("fails permanently when the actor lacks write access", async () => {
	const app = await setup({ permission: "read" });
	try {
		const id = await app.run(helpRequest());
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome.status, "failed");
		assert.match(
			record.state.outcome.status === "failed" ? record.state.outcome.error.message : "",
			/needs write access/,
		);
		const doc = await app.harness.snapshot(JobDoc, String(id), BACKGROUND_CONTEXT);
		assert.equal(doc?.status, "failed");
		assert.match([...app.state.comments.values()][0] ?? "", /needs write access/);
	} finally {
		await app.close();
	}
});

test("allows actors listed in repository permissions", async () => {
	const app = await setup({
		permission: null,
		configYaml: "permissions:\n  allow: [trusted]\n",
	});
	try {
		const id = await app.run(helpRequest("trusted"));
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome.status, "completed");
	} finally {
		await app.close();
	}
});

test("reports a repository failure in the progress comment", async () => {
	const app = await setup({ repoFailure: 502 });
	try {
		const id = await app.run(helpRequest());
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome.status, "failed");
		assert.match(
			record.state.outcome.status === "failed" ? record.state.outcome.error.message : "",
			/502/,
		);
		assert.match([...app.state.comments.values()][0] ?? "", /could not complete this request/);
	} finally {
		await app.close();
	}
});

test("sleeps and retries a transient failure", async () => {
	const app = await setup({ repoFailure: 502 });
	try {
		const id = await app.run(helpRequest(), { maxAttempts: 2 });
		const record = await waitForTaskState(
			app.harness,
			id,
			(candidate) => candidate.state.status === "sleeping",
		);
		assert.equal(record.state.status, "sleeping");
		const doc = await app.harness.snapshot(JobDoc, String(id), BACKGROUND_CONTEXT);
		assert.equal(doc?.status, "queued");
		assert.match(doc?.error ?? "", /502/);
		assert.match([...app.state.comments.values()][0] ?? "", /will retry/);
	} finally {
		await app.close();
	}
});

test("opens a pull request from a work command", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-remote-"));
	const work = join(root, "work");
	mkdirSync(work, { recursive: true });
	await runGit(["init", "-q", "-b", "main"], { cwd: work });
	writeFileSync(join(work, "README.md"), "initial\n");
	await runGit(["add", "."], { cwd: work });
	await runGit(
		["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial"],
		{ cwd: work },
	);
	const bare = join(root, "bare.git");
	await runGit(["clone", "-q", "--bare", work, bare], { cwd: root });

	const app = await setup({
		remoteUrl: bare,
		responses: [
			fauxAssistantMessage(
				fauxToolCall("write", { path: "new.txt", content: "hello\n" }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Added new.txt"),
		],
	});
	try {
		const id = await app.run(workRequest("add a new file"));
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome.status, "completed");
		const result =
			record.state.outcome.status === "completed"
				? (record.state.outcome.result as unknown as {
						result: Record<string, unknown>;
					})
				: { result: {} };
		const branch = String(result.result.branch);
		assert.match(branch, /^pig\/7-/);

		const refs = await runGit(["ls-remote", bare], { cwd: root });
		assert.match(refs.stdout, new RegExp(`refs/heads/${branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
		const commitIdentity = await runGit(["log", "-1", "--format=%an <%ae>", branch], { cwd: bare });
		assert.equal(commitIdentity.stdout.trim(), "pig[bot] <987654321+pig[bot]@users.noreply.github.com>");
		assert.equal(app.state.pullRequests.length, 1);
		assert.equal(app.state.pullRequests[0]?.head, branch);
		assert.equal(app.state.pullRequests[0]?.base, "main");
		assert.match(
			[...app.state.comments.values()].join("\n"),
			/opened a pull request/,
		);
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("cancels a waiting job and reports the cancellation", async () => {
	const app = await setup();
	try {
		const previous = await app.sleeper();
		const id = await app.run(helpRequest(), { previousTaskId: previous });
		await waitForTaskState(
			app.harness,
			id,
			(candidate) => candidate.state.status === "waiting",
		);
		assert.equal(await app.harness.abortTask(id, BACKGROUND_CONTEXT), "marked");
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome.status, "aborted");
		const doc = await app.harness.snapshot(JobDoc, String(id), BACKGROUND_CONTEXT);
		assert.equal(doc?.status, "cancelled");
		assert.match([...app.state.comments.values()][0] ?? "", /cancelled this job/);
	} finally {
		await app.close();
	}
});


function reviewRequest(): JobRequest {
	return {
		kind: "review",
		auto: false,
		headSha: null,
		focus: null,
		origin: "github",
		actor: "alice",
		source: { type: "pull_request", number: 5, title: "Add app" },
		trigger: {
			commentId: 1002,
			commentBody: "@pig review",
			commentAuthor: "alice",
			reviewComment: null,
		},
		receivedAt: Date.now(),
	};
}

test("reviews a pull request with inline findings", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-review-"));
	const work = join(root, "work");
	mkdirSync(work, { recursive: true });
	await runGit(["init", "-q", "-b", "main"], { cwd: work });
	writeFileSync(join(work, "README.md"), "initial\n");
	await runGit(["add", "."], { cwd: work });
	await runGit(
		["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial"],
		{ cwd: work },
	);
	await runGit(["checkout", "-q", "-b", "feature"], { cwd: work });
	mkdirSync(join(work, "src"), { recursive: true });
	writeFileSync(
		join(work, "src", "app.ts"),
		"export const value = 1;\nexport const bug = value / 0;\n",
	);
	await runGit(["add", "-A"], { cwd: work });
	await runGit(
		["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "feature"],
		{ cwd: work },
	);
	const headSha = (await runGit(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();
	const bare = join(root, "bare.git");
	await runGit(["clone", "-q", "--bare", work, bare], { cwd: root });
	await runGit(["push", "-q", bare, "HEAD:refs/pull/5/head"], { cwd: work });

	const diff = `diff --git a/src/app.ts b/src/app.ts
new file mode 100644
--- /dev/null
+++ b/src/app.ts
@@ -0,0 +1,2 @@
+export const value = 1;
+export const bug = value / 0;
`;
	const app = await setup({
		remoteUrl: bare,
		responses: [
			fauxAssistantMessage(
				JSON.stringify({
					summary: "Found a division bug.",
					verdict: "request_changes",
					findings: [
						{
							path: "src/app.ts",
							line: 2,
							side: "RIGHT",
							severity: "blocker",
							body: "Division by zero.",
						},
					],
				}),
			),
		],
	});
	app.state.pullRequest = {
		number: 5,
		title: "Add app",
		body: "Adds an app.",
		state: "open",
		merged: false,
		user: { login: "alice" },
		head: { sha: headSha, ref: "feature" },
		base: { ref: "main" },
	};
	app.state.diff = diff;
	app.state.files = [{ filename: "src/app.ts", status: "added", additions: 2, deletions: 0 }];
	try {
		const id = await app.run(reviewRequest());
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome.status, "completed");
		assert.equal(app.state.reviewRequests.length, 1);
		const review = app.state.reviewRequests[0]!;
		assert.equal(review.event, "REQUEST_CHANGES");
		assert.equal(review.commit_id, headSha);
		assert.equal(review.comments.length, 1);
		assert.equal(review.comments[0]?.path, "src/app.ts");
		assert.equal(review.comments[0]?.line, 2);
		assert.equal(review.comments[0]?.side, "RIGHT");
		assert.match(review.comments[0]?.body ?? "", /Division by zero/);
		assert.match(review.body, /Found a division bug/);
		assert.match([...app.state.comments.values()].join("\n"), /posted a review/);
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

async function prepareRemote(root: string, withFeatureBranch: boolean): Promise<{
	bare: string;
	headSha: string;
}> {
	const work = join(root, "work");
	mkdirSync(work, { recursive: true });
	await runGit(["init", "-q", "-b", "main"], { cwd: work });
	writeFileSync(join(work, "README.md"), "initial\n");
	await runGit(["add", "."], { cwd: work });
	await runGit(
		["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial"],
		{ cwd: work },
	);
	let headSha = (await runGit(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();
	if (withFeatureBranch) {
		await runGit(["checkout", "-q", "-b", "feature"], { cwd: work });
		writeFileSync(join(work, "feature.txt"), "feature\n");
		await runGit(["add", "."], { cwd: work });
		await runGit(
			["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "feature"],
			{ cwd: work },
		);
		headSha = (await runGit(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();
	}
	const bare = join(root, "bare.git");
	await runGit(["clone", "-q", "--bare", work, bare], { cwd: root });
	if (withFeatureBranch) {
		await runGit(["update-ref", "refs/pull/5/head", headSha], { cwd: bare });
	}
	return { bare, headSha };
}

function patchRequest(): JobRequest {
	return {
		kind: "work",
		origin: "console",
		target: "patch",
		instructions: "Add a patch file",
		actor: "alice",
		source: { type: "pull_request", number: 5, title: "Add app" },
		trigger: {
			commentId: null,
			commentBody: null,
			commentAuthor: null,
			reviewComment: null,
		},
		receivedAt: Date.now(),
	};
}

function generatedRequest(): JobRequest {
	return {
		kind: "work",
		origin: "console",
		target: "new",
		instructions: "Add a generated file",
		actor: "alice",
		source: { type: "generated", number: null, title: "Console request" },
		trigger: {
			commentId: null,
			commentBody: null,
			commentAuthor: null,
			reviewComment: null,
		},
		receivedAt: Date.now(),
	};
}

function completedResult(record: NonNullable<Awaited<ReturnType<Harness["getTask"]>>>) {
	const outcome = record.state.outcome;
	assert.equal(outcome?.status, "completed");
	return outcome?.status === "completed"
		? (outcome.result as unknown as { result: Record<string, unknown> })
		: { result: {} };
}

test("opens a draft patch pull request above the anchored pull request", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-patch-"));
	const { bare, headSha } = await prepareRemote(root, true);
	const app = await setup({
		remoteUrl: bare,
		responses: [
			fauxAssistantMessage(
				fauxToolCall("write", { path: "patch.txt", content: "patch\n" }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Added patch.txt"),
		],
	});
	app.state.pullRequest.head = { sha: headSha, ref: "feature", repo: { full_name: "acme/app" } };
	try {
		const id = await app.run(patchRequest());
		const result = completedResult(await app.harness.waitForTask(id, BACKGROUND_CONTEXT));
		const branch = String(result.result.branch);
		assert.match(branch, /^pig\/5-patch-/);

		const refs = await runGit(["ls-remote", bare], { cwd: root });
		assert.match(refs.stdout, new RegExp(`refs/heads/${branch}`));
		assert.equal(app.state.pullRequests.length, 1);
		assert.equal(app.state.pullRequests[0]?.base, "feature");
		assert.equal(app.state.pullRequests[0]?.draft, true);
		assert.match(app.state.pullRequests[0]?.body ?? "", /Patch for #5/);
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("rejects the head target for a fork pull request", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-fork-"));
	const { bare, headSha } = await prepareRemote(root, true);
	const app = await setup({ remoteUrl: bare });
	app.state.pullRequest.head = {
		sha: headSha,
		ref: "feature",
		repo: { full_name: "someone/app" },
	};
	try {
		const request = patchRequest();
		const id = await app.run({
			...(request as Extract<JobRequest, { kind: "work" }>),
			target: "head",
		});
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome.status, "failed");
		assert.match(
			record.state.outcome.status === "failed" ? record.state.outcome.error.message : "",
			/fork/,
		);
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("creates an anchor issue for a console work command without one", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-anchor-"));
	const { bare } = await prepareRemote(root, false);
	const app = await setup({
		remoteUrl: bare,
		responses: [
			fauxAssistantMessage(
				fauxToolCall("write", { path: "generated.txt", content: "generated\n" }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Added generated.txt"),
		],
	});
	try {
		const id = await app.run(generatedRequest());
		const result = completedResult(await app.harness.waitForTask(id, BACKGROUND_CONTEXT));

		assert.equal(app.state.createdIssues.length, 1);
		const anchor = app.state.createdIssues[0];
		assert.equal(anchor?.title, "Console request");
		assert.match(anchor?.body ?? "", /pig-anchor-/);
		assert.match(anchor?.body ?? "", /Requested by @alice/);

		assert.match(String(result.result.branch), /^pig\/70-/);
		assert.equal(app.state.pullRequests[0]?.head, String(result.result.branch));
		assert.equal(app.state.pullRequests[0]?.base, "main");
		assert.match(app.state.pullRequests[0]?.body ?? "", /Closes #70/);

		const comments = [...app.state.commentIssues.entries()];
		assert.ok(comments.some(([, issueNumber]) => issueNumber === 70));
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("answers a console control command on the job instead of GitHub", async () => {
	const app = await setup();
	try {
		const id = await app.run({
			kind: "control",
			action: "help",
			message: null,
			origin: "console",
			actor: "alice",
			source: { type: "repository", number: null, title: null },
			trigger: {
				commentId: null,
				commentBody: null,
				commentAuthor: null,
				reviewComment: null,
			},
			receivedAt: Date.now(),
		});
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome?.status, "completed");
		const doc = await app.harness.snapshot(JobDoc, String(id), BACKGROUND_CONTEXT);
		assert.match(doc?.reply ?? "", /PiG — Pi-durable In GitHub/);
		assert.equal(app.state.comments.size, 0);
	} finally {
		await app.close();
	}
});

function intentRequest(text: string): Extract<JobRequest, { kind: "intent" }> {
	return {
		kind: "intent",
		origin: "github",
		actor: "alice",
		text,
		source: { type: "pull_request", number: 5, title: "Add app" },
		trigger: {
			commentId: 1004,
			commentBody: `@pig ${text}`,
			commentAuthor: "alice",
			reviewComment: null,
		},
		receivedAt: Date.now(),
	};
}

test("resolves a natural-language mention into a reply instead of a code change", async () => {
	const app = await setup({
		responses: [
			fauxAssistantMessage('{"intent":"reply","text":"Nothing is running right now."}'),
		],
	});
	try {
		const id = await app.run(intentRequest("what's going on?"));
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome?.status, "completed");
		const doc = await app.harness.snapshot(JobDoc, String(id), BACKGROUND_CONTEXT);
		assert.deepEqual(doc?.resolvedIntent, { kind: "reply", text: "Nothing is running right now." });
		assert.equal(doc?.summary, "Control command: notice");
		assert.equal(app.state.pullRequests.length, 0, "no pull request for a question");
		assert.match([...app.state.comments.values()].join("\n"), /Nothing is running right now/);
	} finally {
		await app.close();
	}
});

test("never turns an unparseable classification into a code change", async () => {
	const app = await setup({ responses: [fauxAssistantMessage("I think so?")] });
	try {
		const id = await app.run(intentRequest("looks good to me"));
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome?.status, "completed");
		assert.equal(app.state.pullRequests.length, 0);
		const doc = await app.harness.snapshot(JobDoc, String(id), BACKGROUND_CONTEXT);
		assert.equal((doc?.resolvedIntent as { kind?: string } | null)?.kind, "reply");
		assert.match([...app.state.comments.values()].join("\n"), /could not tell what to do/);
	} finally {
		await app.close();
	}
});

test("resolves a natural-language stop into cancellation", async () => {
	const app = await setup({
		responses: [fauxAssistantMessage('{"intent":"cancel"}')],
	});
	try {
		const id = await app.run(intentRequest("please stop everything"));
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome?.status, "completed");
		assert.match([...app.state.comments.values()].join("\n"), /Cancellation requested/);
	} finally {
		await app.close();
	}
});

test("routes natural-language reply through SubQ decision model and answers with chat model", async () => {
	let systemOneCalls = 0;
	const app = await setup({
		decisionModel: "gateway/subq/subq-snap-1.3",
		decisionFetch: (async (input: string | URL | Request) => {
			assert.equal(String(input), "https://gateway.example.com/v1/systemone");
			systemOneCalls += 1;
			return Response.json({
				answers: {
					intent: { choice: "reply", confidence: 0.93 },
					needs_code_change: { noul: 0.04 },
				},
			});
		}) as typeof globalThis.fetch,
		responses: [fauxAssistantMessage("No jobs are running right now.")],
	});
	try {
		const id = await app.run(intentRequest("any updates on this PR?"));
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome?.status, "completed");
		assert.equal(systemOneCalls, 1);
		const doc = await app.harness.snapshot(JobDoc, String(id), BACKGROUND_CONTEXT);
		assert.deepEqual(doc?.resolvedIntent, {
			kind: "reply",
			text: "No jobs are running right now.",
		});
		assert.match([...app.state.comments.values()].join("\n"), /No jobs are running right now/);
	} finally {
		await app.close();
	}
});

test("SubQ natural-language cancel interrupts a live repo chain without waiting behind it", async () => {
	let cancelledRunning = false;
	const app = await setup({
		decisionModel: "gateway/subq/subq-snap-1.3",
		decisionFetch: (async () =>
			Response.json({
				answers: {
					intent: { choice: "cancel", confidence: 0.97 },
					needs_code_change: { noul: 0.01 },
				},
			})) as typeof globalThis.fetch,
		cancelRepoJobs: async () => {
			cancelledRunning = true;
			return { cancelled: 1, running: 1 };
		},
	});
	try {
		const sleeperId = await app.sleeper();
		await app.harness.commit(async (tx) => {
			const repoDoc = await tx.doc(RepoDoc, REPO.full_name, null);
			repoDoc.tailTaskId = Number(sleeperId);
			return undefined;
		}, BACKGROUND_CONTEXT);

		// Intent task starts with previousTaskId: null (unchained) and completes immediately.
		const id = await app.run(intentRequest("stop whatever is running"));
		const record = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(record.state.outcome?.status, "completed");
		assert.equal(cancelledRunning, true);
		assert.match([...app.state.comments.values()].join("\n"), /Cancellation requested/);

		// Tail stays pointed at the sleeper because control intents never join the chain.
		const repoDoc = await app.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.equal(repoDoc?.tailTaskId, Number(sleeperId));
		await app.harness.abortTask(sleeperId, BACKGROUND_CONTEXT);
	} finally {
		await app.close();
	}
});

test("SubQ work intent late-chains behind an active repo job and reuses cached intent on wake", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-late-chain-"));
	const { bare } = await prepareRemote(root, false);
	let systemOneCalls = 0;
	const app = await setup({
		remoteUrl: bare,
		decisionModel: "gateway/subq/subq-snap-1.3",
		decisionFetch: (async () => {
			systemOneCalls += 1;
			return Response.json({
				answers: {
					intent: { choice: "work", confidence: 0.94 },
					needs_code_change: { noul: 0.91 },
				},
			});
		}) as typeof globalThis.fetch,
		responses: [fauxAssistantMessage("No changes needed.")],
	});
	try {
		const sleeperId = await app.sleeper();
		await app.harness.commit(async (tx) => {
			const repoDoc = await tx.doc(RepoDoc, REPO.full_name, null);
			repoDoc.tailTaskId = Number(sleeperId);
			return undefined;
		}, BACKGROUND_CONTEXT);

		const id = await app.run({
			...intentRequest("add a test for edge cases"),
			source: { type: "issue", number: 7, title: "An issue" },
		});

		// Wait until the intent job has classified and parked waiting behind the sleeper.
		const deadline = Date.now() + 5_000;
		let parked = false;
		while (Date.now() < deadline) {
			const current = await app.harness.getTask(id, BACKGROUND_CONTEXT);
			if (current?.state.status === "waiting") {
				parked = true;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(parked, true, "work intent must wait behind the active repository tail");
		assert.equal(systemOneCalls, 1);

		const repoDoc = await app.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.equal(repoDoc?.tailTaskId, Number(id));

		// Completing/aborting the predecessor wakes the late-chained work job.
		await app.harness.abortTask(sleeperId, BACKGROUND_CONTEXT);
		const settled = await app.harness.waitForTask(id, BACKGROUND_CONTEXT);
		assert.equal(settled.state.outcome?.status, "completed");
		assert.equal(
			systemOneCalls,
			1,
			"waking after waiting must reuse the checkpointed intent instead of calling SubQ again",
		);
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("an intent recorded under an older spelling joins the canonical repository chain", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-legacy-chain-"));
	const { bare } = await prepareRemote(root, false);
	const app = await setup({
		remoteUrl: bare,
		decisionModel: "gateway/subq/subq-snap-1.3",
		decisionFetch: (async () =>
			Response.json({
				answers: {
					intent: { choice: "work", confidence: 0.94 },
					needs_code_change: { noul: 0.91 },
				},
			})) as typeof globalThis.fetch,
		responses: [fauxAssistantMessage("No changes needed.")],
	});
	try {
		// A task created before the repository key was canonical carries GitHub's
		// spelling. Its chain tail still has to land on the key, or the next job for
		// this repository would serialize against a different document.
		const id = await app.run(
			{
				...intentRequest("add a test for edge cases"),
				source: { type: "issue", number: 7, title: "An issue" },
			},
			{ repo: "Acme/App" },
		);

		const deadline = Date.now() + 5_000;
		let chained = false;
		while (Date.now() < deadline) {
			const current = await app.harness.getTask(id, BACKGROUND_CONTEXT);
			const checkpoint = current?.state.checkpoint as { chained?: boolean } | null;
			if (checkpoint?.chained === true) {
				chained = true;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(chained, true, "the resolved work intent joins the repository chain");

		const keyed = await app.harness.snapshot(RepoDoc, "acme/app", BACKGROUND_CONTEXT);
		assert.equal(keyed?.tailTaskId, Number(id));
		const legacy = await app.harness.snapshot(RepoDoc, "Acme/App", BACKGROUND_CONTEXT);
		assert.equal(
			legacy?.tailTaskId ?? null,
			null,
			"the older spelling must not own a chain of its own",
		);
		await app.harness.abortTask(id, BACKGROUND_CONTEXT);
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("automatic review adds eyes reaction and neither auto nor manual reviews repeat the same head commit", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-rereview-"));
	const { bare, headSha } = await prepareRemote(root, true);
	const diff = `diff --git a/src/app.ts b/src/app.ts
new file mode 100644
--- /dev/null
+++ b/src/app.ts
@@ -0,0 +1,1 @@
+export const value = 1;
`;
	const app = await setup({
		remoteUrl: bare,
		responses: [
			fauxAssistantMessage('{"summary":"First look","verdict":"comment","findings":[]}'),
			fauxAssistantMessage('{"summary":"Focused look","verdict":"comment","findings":[]}'),
			fauxAssistantMessage('{"summary":"Fresh look after dismiss","verdict":"comment","findings":[]}'),
			fauxAssistantMessage('{"summary":"Second commit look","verdict":"comment","findings":[]}'),
		],
	});
	app.state.diff = diff;
	app.state.files = [{ filename: "src/app.ts", status: "added", additions: 1, deletions: 0 }];
	app.state.pullRequest = {
		number: 5,
		title: "Add app",
		body: "Adds an app.",
		state: "open",
		merged: false,
		user: { login: "alice" },
		head: { sha: headSha, ref: "feature" },
		base: { ref: "main" },
	};
	try {
		// 1. Automatic review starts -> adds 👀 reaction, posts review for headSha, and removes 👀 on finish.
		const baseReview = reviewRequest();
		assert.equal(baseReview.kind, "review");
		const autoReq: JobRequest = {
			...baseReview,
			auto: true,
			headSha,
		};
		const first = await app.run(autoReq);
		const firstRecord = await app.harness.waitForTask(first, BACKGROUND_CONTEXT);
		assert.equal(firstRecord.state.outcome?.status, "completed");
		assert.equal(app.state.reviews.length, 1);
		assert.deepEqual(app.state.reactions, [{ issue_number: 5, content: "eyes" }]);
		assert.deepEqual(app.state.deletedReactions, [{ issue_number: 5, reaction_id: 1 }]);

		// 2. Bare manual review at the SAME headSha skips without re-running the agent or posting a second review.
		const second = await app.run(reviewRequest());
		const secondRecord = await app.harness.waitForTask(second, BACKGROUND_CONTEXT);
		assert.equal(secondRecord.state.outcome?.status, "completed");
		assert.equal(app.state.reviews.length, 1);
		assert.equal(app.state.reactions.length, 1);
		const comments = [...app.state.comments.values()];
		assert.ok(
			comments.some(
				(body) =>
					body.includes(headSha.slice(0, 10)) &&
					body.includes("https://github.com/acme/app/pull/5#review"),
			),
		);

		// 3. Another automatic review at the same headSha also skips without adding another reaction.
		const third = await app.run(autoReq);
		const thirdRecord = await app.harness.waitForTask(third, BACKGROUND_CONTEXT);
		assert.equal(thirdRecord.state.outcome?.status, "completed");
		assert.equal(app.state.reviews.length, 1);
		assert.equal(app.state.reactions.length, 1);

		// 4. An explicit review with a custom focus at the same headSha still runs a targeted review.
		const focused = await app.run({ ...baseReview, focus: "check concurrency" });
		const focusedRecord = await app.harness.waitForTask(focused, BACKGROUND_CONTEXT);
		assert.equal(focusedRecord.state.outcome?.status, "completed");
		assert.equal(app.state.reviews.length, 2);

		// 5. If all earlier reviews on headSha were dismissed (or pending), a bare manual review runs fresh.
		for (const review of app.state.reviews) {
			review.state = "DISMISSED";
		}
		app.state.reviews.push({
			html_url: "https://github.com/acme/app/pull/5#pending",
			commit_id: headSha,
			state: "PENDING",
			user: { login: "pig[bot]" },
		});
		const afterDismiss = await app.run(reviewRequest());
		const afterDismissRecord = await app.harness.waitForTask(afterDismiss, BACKGROUND_CONTEXT);
		assert.equal(afterDismissRecord.state.outcome?.status, "completed");
		assert.equal(app.state.reviews.length, 4);

		// 6. Once a new commit arrives (different headSha), bare manual review runs normally and posts a fresh review.
		app.state.pullRequest.head.sha = "2222222222222222222222222222222222222222";
		const fourth = await app.run(reviewRequest());
		const fourthRecord = await app.harness.waitForTask(fourth, BACKGROUND_CONTEXT);
		assert.equal(fourthRecord.state.outcome?.status, "completed");
		assert.equal(app.state.reviews.length, 5);
		assert.equal(app.state.reactions.length, 1);
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("resolveBotCommitAuthor uses bot user id and falls back to appId on lookup failure", async () => {
	const resolved = await resolveBotCommitAuthor({
		appId: 5709075,
		appSlug: "yangs-pig",
		logger: silentLogger(),
		octokit: {
			users: {
				getByUsername: async ({ username }: { username: string }) => {
					assert.equal(username, "yangs-pig[bot]");
					return { data: { id: 355239046 } };
				},
			},
		} as unknown as Octokit,
	});
	assert.deepEqual(resolved, {
		name: "yangs-pig[bot]",
		email: "355239046+yangs-pig[bot]@users.noreply.github.com",
	});

	const fallback = await resolveBotCommitAuthor({
		appId: 5709075,
		appSlug: "yangs-pig",
		logger: silentLogger(),
		octokit: {
			users: {
				getByUsername: async () => {
					throw new Error("rate limited");
				},
			},
		} as unknown as Octokit,
	});
	assert.deepEqual(fallback, {
		name: "yangs-pig[bot]",
		email: "5709075+yangs-pig[bot]@users.noreply.github.com",
	});
});

test("resolveBotCommitAuthor caches settled bot user id per octokit client, isolates clients, and retries after failures", async () => {
	// 1. Reuses settled bot user ID on subsequent calls on the same client.
	let clientACalls = 0;
	const clientA = {
		users: {
			getByUsername: async ({ username }: { username: string }) => {
				clientACalls += 1;
				assert.equal(username, "yangs-pig[bot]");
				return { data: { id: 355239046 } };
			},
		},
	} as unknown as Octokit;

	const first = await resolveBotCommitAuthor({
		appId: 5709075,
		appSlug: "yangs-pig",
		logger: silentLogger(),
		octokit: clientA,
	});
	assert.deepEqual(first, {
		name: "yangs-pig[bot]",
		email: "355239046+yangs-pig[bot]@users.noreply.github.com",
	});
	assert.equal(clientACalls, 1);

	const second = await resolveBotCommitAuthor({
		appId: 5709075,
		appSlug: "yangs-pig",
		logger: silentLogger(),
		octokit: clientA,
	});
	assert.deepEqual(second, first);
	assert.equal(clientACalls, 1, "subsequent call on same client should hit the settled cache");

	// 2. Isolates distinct octokit clients even for the same appSlug.
	let clientBCalls = 0;
	const clientB = {
		users: {
			getByUsername: async () => {
				clientBCalls += 1;
				return { data: { id: 999888777 } };
			},
		},
	} as unknown as Octokit;

	const fromClientB = await resolveBotCommitAuthor({
		appId: 5709075,
		appSlug: "yangs-pig",
		logger: silentLogger(),
		octokit: clientB,
	});
	assert.equal(clientBCalls, 1);
	assert.deepEqual(fromClientB, {
		name: "yangs-pig[bot]",
		email: "999888777+yangs-pig[bot]@users.noreply.github.com",
	});

	// 3. Does not cache failed or invalid lookups so transient errors are retried.
	let flakyCalls = 0;
	const flakyClient = {
		users: {
			getByUsername: async () => {
				flakyCalls += 1;
				if (flakyCalls === 1) {
					throw new Error("rate limited");
				}
				if (flakyCalls === 2) {
					return { data: { id: 0 } };
				}
				if (flakyCalls === 3) {
					return { data: { id: 1.5 } };
				}
				return { data: { id: 444555666 } };
			},
		},
	} as unknown as Octokit;

	const afterError = await resolveBotCommitAuthor({
		appId: 5709075,
		appSlug: "yangs-pig",
		logger: silentLogger(),
		octokit: flakyClient,
	});
	assert.deepEqual(afterError, {
		name: "yangs-pig[bot]",
		email: "5709075+yangs-pig[bot]@users.noreply.github.com",
	});

	const afterZeroId = await resolveBotCommitAuthor({
		appId: 5709075,
		appSlug: "yangs-pig",
		logger: silentLogger(),
		octokit: flakyClient,
	});
	assert.deepEqual(afterZeroId, {
		name: "yangs-pig[bot]",
		email: "5709075+yangs-pig[bot]@users.noreply.github.com",
	});

	const afterNonIntegerId = await resolveBotCommitAuthor({
		appId: 5709075,
		appSlug: "yangs-pig",
		logger: silentLogger(),
		octokit: flakyClient,
	});
	assert.deepEqual(afterNonIntegerId, {
		name: "yangs-pig[bot]",
		email: "5709075+yangs-pig[bot]@users.noreply.github.com",
	});

	const recovered = await resolveBotCommitAuthor({
		appId: 5709075,
		appSlug: "yangs-pig",
		logger: silentLogger(),
		octokit: flakyClient,
	});
	assert.deepEqual(recovered, {
		name: "yangs-pig[bot]",
		email: "444555666+yangs-pig[bot]@users.noreply.github.com",
	});

	const cachedAfterRecovery = await resolveBotCommitAuthor({
		appId: 5709075,
		appSlug: "yangs-pig",
		logger: silentLogger(),
		octokit: flakyClient,
	});
	assert.deepEqual(cachedAfterRecovery, recovered);
	assert.equal(flakyCalls, 4, "should retry after error and invalid ids, then cache recovered id");
});

test("LocalBriefRunner persists cacheMetrics via recordCacheMetrics and runDurableAgent does not commit JobDoc.cacheMetrics directly", async () => {
	const models = createModels();
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("All done.")]);
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(WorkTools);
	registry.install(ReviewTools);
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models, registry, settings: { extensions: [] } },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		const probeTask = defineTask<Record<string, never>, { phase: "done" }, Record<string, never>>({
			name: "probe.cache",
			version: 1,
			initial: () => ({ phase: "done" }),
			phases: {
				done: async (_task, runtime, context) => {
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result: {} } }),
						context,
					);
				},
			},
			abort: async (_task, runtime, context) => {
				await runtime.commit(
					() => ({ status: "terminal", outcome: { status: "aborted", reason: "cancelled" } }),
					context,
				);
			},
		});
		registry.install({ name: "probe.cache", tasks: [probeTask] });
		const taskId = await harness.commit(
			(tx) =>
				tx.createTask(probeTask, {}, {
					ownership: { kind: "conversation" },
					conversationId: root.id,
				}),
			BACKGROUND_CONTEXT,
		);
		const model = (await models.getAvailable())[0]!;

		// 1. Direct runDurableAgent returns cacheMetrics without mutating JobDoc.cacheMetrics.
		const agentRun = await runDurableAgent(
			{
				harness,
				jobId: String(taskId),
				taskId,
				attempt: 1,
				model: { provider: model.provider, modelId: model.id },
				thinking: null,
				maxTurns: 3,
				instructions: "Reply concisely.",
				toolExtensions: { work: WorkTools, review: ReviewTools },
				logger: silentLogger(),
			},
			{
				cwd: "/tmp",
				prompt: "Say hello",
				tools: "work",
				timeoutMs: 30_000,
				signal: new AbortController().signal,
			},
			BACKGROUND_CONTEXT,
		);
		assert.equal(agentRun.status, "done");
		assert.ok(agentRun.cacheMetrics && agentRun.cacheMetrics.requests > 0);
		const docAfterAgent = await harness.snapshot(JobDoc, String(taskId), BACKGROUND_CONTEXT);
		assert.equal(docAfterAgent?.cacheMetrics ?? null, null);

		// 2. LocalBriefRunner invokes recordCacheMetrics with the returned metrics.
		const recorded: PromptCacheMetrics[] = [];
		const sampleMetrics: PromptCacheMetrics = {
			requests: 2,
			inputTokens: 100,
			outputTokens: 50,
			cacheReadTokens: 80,
			cacheWriteTokens: 20,
			costUsd: 0.01,
			missedRequests: 0,
			missedCostUsd: 0,
		};
		const baseSha = "a".repeat(40);
		const workspace: JobWorkspace = {
			id: "ws-1",
			prepareCheckout: async () => ({ repoDir: "/tmp/fake-repo", baseSha }),
			writeFile: async () => {},
			headCommit: async () => baseSha,
			resetSoftTo: async () => {},
			readTextFile: async () => null,
			removePath: async () => {},
			listChangedPaths: async () => [],
			revertWorkflowChanges: async () => ({ reverted: [] }),
			commitAll: async () => null,
			pushBranch: async () => {},
			resetConfig: async () => {},
			cleanup: async () => {},
		};
		const runner = createLocalBriefRunner({
			logger: silentLogger(),
			harness,
			octokit: {} as Octokit,
			repoInfo: { owner: "acme", name: "app", fullName: "acme/app", defaultBranch: "main", archived: false },
			jobId: String(taskId),
			taskId,
			attempt: 2,
			model,
			thinking: null,
			instructions: { work: "work", review: "review" },
			toolExtensions: { work: WorkTools, review: ReviewTools },
			workspace,
			context: BACKGROUND_CONTEXT,
			remoteUrl: "https://github.com/acme/app.git",
			addEvent: async () => {},
			recordCacheMetrics: async (metrics) => {
				recorded.push(metrics);
			},
			runAgent: async () => ({
				status: "done",
				finalText: "No changes needed.",
				error: null,
				retryable: false,
				cacheMetrics: sampleMetrics,
			}),
		});
		const result = await runner.runWorkBrief(
			{
				kind: "work",
				briefId: "brief-1",
				jobId: String(taskId),
				repo: "acme/app",
				attempt: 2,
				remoteUrl: "https://github.com/acme/app.git",
				gitToken: "tok",
				checkoutRef: "main",
				localBranch: "pig/1-fix",
				defaultBranch: "main",
				target: "new",
				allowWorkflowChanges: false,
				commitAuthor: { name: "pig[bot]", email: "1+pig[bot]@users.noreply.github.com" },
				fallbackCommitTitle: "Fix",
				fallbackPrTitle: "Fix",
				prompt: "Fix",
				instructions: "work",
				model: runner.model,
				maxTurns: 4,
				timeoutMs: 30_000,
			},
			new AbortController().signal,
		);
		assert.equal(result.status, "done");
		assert.equal(result.commitSha, null);
		assert.deepEqual(recorded, [sampleMetrics]);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("createCodingHostAdapter unifies none, local, and remote host lifecycles", async () => {
	const noneAdapter = createCodingHostAdapter({ kind: "none" });
	assert.equal(noneAdapter.canRunCoding(), false);
	assert.equal(
		await noneAdapter.openAttemptSession({} as Parameters<typeof noneAdapter.openAttemptSession>[0]),
		null,
	);
	assert.throws(
		() => noneAdapter.createBriefRunner({} as Parameters<typeof noneAdapter.createBriefRunner>[0]),
		/No model is configured/,
	);

	const cancelledBriefs: string[] = [];
	const remoteAdapter = createCodingHostAdapter({
		kind: "remote",
		transport: {
			runBrief: async () => {
				throw new Error("not used");
			},
			cancelBrief: async (briefId) => {
				cancelledBriefs.push(briefId);
			},
		},
	});
	assert.equal(remoteAdapter.canRunCoding(), true);
	assert.equal(
		await remoteAdapter.openAttemptSession({} as Parameters<typeof remoteAdapter.openAttemptSession>[0]),
		null,
	);
	await remoteAdapter.abortAttempt({
		config: {} as AppConfig,
		input: {
			installationId: 1,
			repo: "acme/app",
			request: workRequest(),
			idempotencyKey: "k",
			maxAttempts: 1,
			previousTaskId: null,
			createdAt: 0,
		},
		taskId: 7 as TaskId,
		jobId: "7",
		attempt: 2,
		signal: new AbortController().signal,
		getGitToken: async () => "tok",
		logger: silentLogger(),
	});
	assert.equal(cancelledBriefs.length, 1);

	let cleaned = 0;
	const fakeWorkspace = {
		cleanup: async () => {
			cleaned += 1;
		},
	} as unknown as JobWorkspace;
	const localAdapter = createCodingHostAdapter({
		kind: "local",
		workspaceFactory: async () => fakeWorkspace,
		toolExtensions: { work: WorkTools, review: ReviewTools },
		briefRunnerFactory: createLocalBriefRunner,
		env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? "/tmp" }),
	});
	assert.equal(localAdapter.canRunCoding(), true);
	const session = await localAdapter.openAttemptSession(
		{} as Parameters<typeof localAdapter.openAttemptSession>[0],
	);
	assert.equal(session?.workspace, fakeWorkspace);
	await localAdapter.cleanupAttempt(session, silentLogger());
	assert.equal(cleaned, 1);
	await localAdapter.abortAttempt({
		config: {} as AppConfig,
		input: {
			installationId: 1,
			repo: "acme/app",
			request: workRequest(),
			idempotencyKey: "k",
			maxAttempts: 1,
			previousTaskId: null,
			createdAt: 0,
		},
		taskId: 7 as TaskId,
		jobId: "7",
		attempt: 2,
		signal: new AbortController().signal,
		getGitToken: async () => "tok",
		logger: silentLogger(),
	});
	assert.equal(cleaned, 2);
});

function createMultiPrOctokit(comments: Array<{ issueNumber: number; body: string }>): Octokit {
	const prHeadSha = new Map<number, string>();
	let nextCommentId = 1000;
	let nextReactionId = 5000;
	const request = async (route: string, params: Record<string, unknown> = {}) => {
		if (route === "GET /repos/{owner}/{repo}/installation") {
			return { data: { id: 42 } };
		}
		if (route === "POST /app/installations/{installation_id}/access_tokens") {
			return { data: { token: "ghs_test_token", expires_at: new Date(Date.now() + 3600_000).toISOString() } };
		}
		if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}") {
			const headers = params.headers as Record<string, string> | undefined;
			if (headers?.accept === "application/vnd.github.diff") {
				return {
					data: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
				};
			}
			const prNumber = Number(params.pull_number);
			const sha = prHeadSha.get(prNumber) ?? `sha-pr-${prNumber}`;
			return {
				data: {
					number: prNumber,
					title: `PR #${prNumber}`,
					body: `Body for PR #${prNumber}`,
					state: "open",
					draft: false,
					merged: false,
					user: { login: "alice" },
					head: { sha, ref: `branch-${prNumber}`, repo: { full_name: REPO.full_name } },
					base: { ref: "main", repo: { full_name: REPO.full_name } },
				},
			};
		}
		throw new Error(`Unexpected request: ${route}`);
	};
	const octokit = {
		setHeadSha(prNumber: number, sha: string) {
			prHeadSha.set(prNumber, sha);
		},
		request,
		paginate: async (
			method: (params: unknown) => Promise<{ data: unknown[] }>,
			params: unknown,
		) => (await method(params)).data,
		repos: {
			get: async () => ({ data: REPO }),
			getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }),
			getContent: async () => {
				throw httpError(404);
			},
			getBranch: async () => ({ data: { commit: { sha: "base-sha" } } }),
		},
		issues: {
			get: async ({ issue_number }: { issue_number: number }) => ({
				data: {
					number: issue_number,
					title: `Issue #${issue_number}`,
					body: "fix it",
					state: "open",
					user: { login: "alice" },
				},
			}),
			listComments: async () => ({ data: [] }),
			createComment: async ({ issue_number, body }: { issue_number: number; body: string }) => {
				const id = nextCommentId++;
				comments.push({ issueNumber: issue_number, body });
				return { data: { id } };
			},
			updateComment: async ({ comment_id, body }: { comment_id: number; body: string }) => {
				comments.push({ issueNumber: -comment_id, body });
				return { data: { id: comment_id } };
			},
		},
		reactions: {
			createForIssue: async () => ({ data: { id: nextReactionId++ } }),
			deleteForIssue: async () => ({ data: {} }),
		},
		pulls: {
			get: async ({ pull_number }: { pull_number: number }) =>
				request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { pull_number }),
			listFiles: async () => ({ data: [] }),
			listReviews: async () => ({ data: [] }),
			listReviewComments: async () => ({ data: [] }),
			createReview: async ({ pull_number }: { pull_number: number }) => ({
				data: { id: 700 + pull_number, html_url: `https://github.com/acme/app/pull/${pull_number}#pullrequestreview-1` },
			}),
		},
		users: {
			getByUsername: async () => ({ data: { id: 12345 } }),
		},
	};
	return octokit as unknown as Octokit & { setHeadSha(prNumber: number, sha: string): void };
}

test("runs up to 5 concurrent reviews across PRs, serializes same-PR reviews, isolates work, and scopes cancel to current PR", async () => {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-concurrent-reviews-"));
	const comments: Array<{ issueNumber: number; body: string }> = [];
	const octokit = createMultiPrOctokit(comments) as Octokit & {
		setHeadSha(prNumber: number, sha: string): void;
	};
	const clients: GitHubClients = {
		app: octokit,
		installation: () => octokit,
		installationToken: async () => "ghs_test_token",
	};

	interface ActiveBrief {
		brief: RunnerBriefRequest;
		resolve: (result: RunnerBriefResult) => void;
		cancelled: boolean;
	}
	const activeByKey = new Map<string, ActiveBrief>();
	const startedOrder: string[] = [];
	let inFlightReviews = 0;
	let maxConcurrentReviewsSeen = 0;
	let inFlightWork = 0;

	const briefKey = (brief: RunnerBriefRequest): string =>
		brief.kind === "review" ? `review:${brief.prNumber}:${brief.headSha}` : `work:${brief.briefId}`;

	const finishBrief = (key: string) => {
		const entry = activeByKey.get(key);
		assert.ok(entry, `expected active brief for ${key}`);
		activeByKey.delete(key);
		if (entry.brief.kind === "review") {
			inFlightReviews -= 1;
			entry.resolve({
				kind: "review",
				briefId: entry.brief.briefId,
				status: "done",
				finalText: "LGTM",
				review: { summary: "Looks good", verdict: "comment", findings: [] },
				error: null,
				retryable: false,
			});
		} else {
			inFlightWork -= 1;
			entry.resolve({
				...workBriefResult(entry.brief.briefId, "base-sha"),
				status: "done",
				finalText: "No changes needed.",
			});
		}
	};

	const transport: RunnerBriefTransport = {
		runBrief: (brief, signal) =>
			new Promise<RunnerBriefResult>((resolve) => {
				const key = briefKey(brief);
				startedOrder.push(key);
				if (brief.kind === "review") {
					inFlightReviews += 1;
					maxConcurrentReviewsSeen = Math.max(maxConcurrentReviewsSeen, inFlightReviews);
				} else {
					inFlightWork += 1;
				}
				const entry: ActiveBrief = { brief, resolve, cancelled: false };
				activeByKey.set(key, entry);
				signal?.addEventListener(
					"abort",
					() => {
						if (!activeByKey.has(key)) return;
						activeByKey.delete(key);
						entry.cancelled = true;
						if (brief.kind === "review") inFlightReviews -= 1;
						else inFlightWork -= 1;
						resolve(
							brief.kind === "review"
								? {
										kind: "review",
										briefId: brief.briefId,
										status: "aborted",
										finalText: "",
										review: null,
										error: "Cancelled",
										retryable: false,
									}
								: {
										...workBriefResult(brief.briefId),
										status: "aborted",
										error: "Cancelled",
									},
						);
					},
					{ once: true },
				);
			}),
		cancelBrief: async (briefId) => {
			for (const [key, entry] of activeByKey) {
				if (entry.brief.briefId === briefId) {
					entry.cancelled = true;
				}
			}
			return { cancelled: true };
		},
	};

	const waitUntil = async (predicate: () => boolean | Promise<boolean>, label: string) => {
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			if (await predicate()) return;
			await new Promise((r) => setTimeout(r, 15));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	};

	const config = baseConfig(workspaceRoot);
	const models = createModels();
	models.setProvider(fauxProvider({ models: [{ id: "faux-1" }] }).provider);
	const app = await createPigRuntime({
		config,
		logger: silentLogger(),
		clients,
		storage: new MemoryStorage(),
		codingHost: { kind: "remote", transport },
		models,
	});
	try {
		const admitPrReview = (prNumber: number, sha: string, deliveryId: string) => {
			octokit.setHeadSha(prNumber, sha);
			return app.admit({
				event: "pull_request",
				deliveryId,
				payload: {
					action: "opened",
					repository: { full_name: REPO.full_name },
					installation: { id: 42 },
					pull_request: {
						number: prNumber,
						title: `PR #${prNumber}`,
						user: { login: "alice", type: "User" },
						head: { sha },
					},
				},
			});
		};

		// Admit 7 PR reviews + 1 work job simultaneously (default review concurrency = 5).
		const reviewIds: number[] = [];
		for (let pr = 1; pr <= 7; pr++) {
			const res = await admitPrReview(pr, `sha-pr-${pr}`, `del-pr-${pr}`);
			reviewIds.push(Number(res.body.jobId));
		}
		const workRes = await app.admit({
			event: "issue_comment",
			deliveryId: "del-work-99",
			payload: {
				action: "created",
				repository: { full_name: REPO.full_name },
				installation: { id: 42 },
				issue: { number: 99, title: "Issue 99", body: "fix", user: { login: "alice" } },
				comment: { id: 9901, body: "@pig fix something", user: { login: "alice", type: "User" } },
			},
		});
		const workId = Number(workRes.body.jobId);

		// Exactly 5 reviews + 1 work job must run concurrently; 2 reviews must wait.
		await waitUntil(() => inFlightReviews === 5 && inFlightWork === 1, "5 reviews + 1 work active");
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(inFlightReviews, 5);
		assert.equal(maxConcurrentReviewsSeen, 5);
		const waitingBefore = await Promise.all(
			reviewIds.map((id) => app.harness.getTask(id as TaskId, BACKGROUND_CONTEXT)),
		);
		assert.equal(
			waitingBefore.filter(
				(r) =>
					r?.state.status === "sleeping" &&
					r.state.signals?.some((s) => s.signal === PoolSlotSignal.name),
			).length,
			2,
			"2 excess reviews must be durably parked on PoolSlotSignal",
		);
		const summariesBefore = await Promise.all(
			reviewIds.map((id) => app.getJob(String(id), REPO.full_name)),
		);
		assert.equal(
			summariesBefore.filter((detail) => detail?.job.status === "waiting").length,
			2,
			"read model must preserve 'waiting' status for pool-parked reviews",
		);

		// Admit a second review on PR #1 while PR #1's first review is still running: must wait on same PR lane.
		const pr1v2Res = await app.admit({
			event: "pull_request",
			deliveryId: "del-pr-1-v2",
			payload: {
				action: "synchronize",
				repository: { full_name: REPO.full_name },
				installation: { id: 42 },
				pull_request: {
					number: 1,
					title: "PR #1",
					user: { login: "alice", type: "User" },
					head: { sha: "sha-pr-1-v2" },
				},
			},
		});
		const pr1v2Id = Number(pr1v2Res.body.jobId);
		await waitUntil(async () => {
			const r = await app.harness.getTask(pr1v2Id as TaskId, BACKGROUND_CONTEXT);
			return r?.state.status === "waiting";
		}, "second review on PR #1 waiting on same-PR lane");
		assert.equal(activeByKey.has("review:1:sha-pr-1-v2"), false);

		// Complete one running review (PR #2) -> one waiting review starts immediately, bringing concurrency back to 5.
		const pr2Key = [...activeByKey.keys()].find((k) => k.startsWith("review:2:"));
		assert.ok(pr2Key, "PR #2 should be among the first 5 running reviews");
		finishBrief(pr2Key);
		await waitUntil(() => inFlightReviews === 5, "6th review acquires freed slot");
		assert.equal(maxConcurrentReviewsSeen, 5);

		// Post `@pig cancel` on PR #3 -> cancels ONLY PR #3, leaves all other PRs and Issue #99 running,
		// and releases PR #3's slot so the 7th review starts!
		const cancelRes = await app.admit({
			event: "issue_comment",
			deliveryId: "del-cancel-pr-3",
			payload: {
				action: "created",
				repository: { full_name: REPO.full_name },
				installation: { id: 42 },
				issue: {
					number: 3,
					title: "PR #3",
					body: "",
					user: { login: "alice" },
					pull_request: { url: "https://api.github.com/repos/acme/app/pulls/3" },
				},
				comment: { id: 3001, body: "@pig cancel", user: { login: "alice", type: "User" } },
			},
		});
		await app.harness.waitForTask(Number(cancelRes.body.jobId) as TaskId, BACKGROUND_CONTEXT);
		const cancelComment = comments.find((c) => c.issueNumber === 3 && /Cancellation requested/.test(c.body));
		assert.ok(cancelComment, "cancel should reply on PR #3");
		assert.match(cancelComment.body, /Cancelled 1 job for #3\./);

		const pr3Record = await app.harness.waitForTask(reviewIds[2]! as TaskId, BACKGROUND_CONTEXT);
		assert.equal(pr3Record.state.outcome?.status, "aborted");
		// Work on Issue #99 must NOT have been cancelled.
		assert.equal(inFlightWork, 1, "work on Issue #99 must survive PR #3 cancellation");
		// Remaining 5th review slot must be filled by the 7th PR review.
		await waitUntil(() => inFlightReviews === 5, "7th review acquires cancelled PR #3's slot");
		assert.equal(maxConcurrentReviewsSeen, 5);

		// Finish PR #1 v1 (updating head SHA to v2 so v2 is not skipped as stale), then confirm v2 runs after v1.
		octokit.setHeadSha(1, "sha-pr-1-v2");
		finishBrief("review:1:sha-pr-1");
		await waitUntil(() => activeByKey.has("review:1:sha-pr-1-v2"), "PR #1 v2 starts after v1 finishes");
		assert.ok(
			startedOrder.indexOf("review:1:sha-pr-1") < startedOrder.indexOf("review:1:sha-pr-1-v2"),
			"same-PR reviews must execute in admission order",
		);

		// Drain all remaining active briefs.
		for (const key of [...activeByKey.keys()]) {
			finishBrief(key);
		}
		const settled = await Promise.all([
			...reviewIds.map((id) => app.harness.waitForTask(id as TaskId, BACKGROUND_CONTEXT)),
			app.harness.waitForTask(pr1v2Id as TaskId, BACKGROUND_CONTEXT),
			app.harness.waitForTask(workId as TaskId, BACKGROUND_CONTEXT),
		]);
		for (let i = 0; i < reviewIds.length; i++) {
			const expected = i === 2 ? "aborted" : "completed";
			assert.equal(settled[i]?.state.outcome?.status, expected, `review PR #${i + 1}`);
		}
		assert.equal(settled[reviewIds.length]?.state.outcome?.status, "completed", "PR #1 v2");
		assert.equal(settled[reviewIds.length + 1]?.state.outcome?.status, "completed", "work #99");

		assert.equal(maxConcurrentReviewsSeen, 5);
		const repoDoc = await app.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.equal(repoDoc?.activeSlots?.review, undefined, "all review slots released on completion");
		assert.deepEqual(repoDoc?.lanes, {}, "completed per-PR review lane tails pruned");
	} finally {
		await app.shutdown();
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});

test("SubQ review intent attaches to per-PR review lane, waits for review slot, and reuses cached intent on wake", async () => {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-intent-review-slot-"));
	const comments: Array<{ issueNumber: number; body: string }> = [];
	const octokit = createMultiPrOctokit(comments) as Octokit & {
		setHeadSha(prNumber: number, sha: string): void;
	};
	const clients: GitHubClients = {
		app: octokit,
		installation: () => octokit,
		installationToken: async () => "ghs_test_token",
	};

	let systemOneCalls = 0;
	const active = new Map<number, (result: RunnerBriefResult) => void>();
	const transport: RunnerBriefTransport = {
		runBrief: (brief) =>
			new Promise<RunnerBriefResult>((resolve) => {
				assert.equal(brief.kind, "review");
				active.set(brief.prNumber, resolve);
			}),
		cancelBrief: async () => ({ cancelled: true }),
	};

	const config = baseConfig(workspaceRoot);
	config.maxConcurrentReviews = 1;
	config.decisionModel = "gateway/subq/subq-snap-1.3";
	config.modelGateway = {
		baseUrl: "https://gateway.example.com/v1",
		apiKey: "sk-test-gateway",
		models: [
			{
				id: "subq/subq-snap-1.3",
				alias: null,
				name: null,
				reasoning: null,
				input: null,
				contextWindow: null,
				maxTokens: null,
				cost: null,
			},
		],
	};

	const models = createModels();
	models.setProvider(fauxProvider({ models: [{ id: "faux-1" }] }).provider);
	const app = await createPigRuntime({
		config,
		logger: silentLogger(),
		clients,
		storage: new MemoryStorage(),
		codingHost: { kind: "remote", transport },
		models,
		decisionFetch: (async () => {
			systemOneCalls += 1;
			return Response.json({
				answers: {
					intent: { choice: "review", confidence: 0.96 },
					needs_code_change: { noul: 0.02 },
				},
			});
		}) as typeof globalThis.fetch,
	});
	try {
		// Occupy the single review slot with PR #1.
		const pr1Res = await app.admit({
			event: "pull_request",
			deliveryId: "slot-pr-1",
			payload: {
				action: "opened",
				repository: { full_name: REPO.full_name },
				installation: { id: 42 },
				pull_request: {
					number: 1,
					title: "PR #1",
					user: { login: "alice", type: "User" },
					head: { sha: "sha-pr-1" },
				},
			},
		});
		const deadline1 = Date.now() + 5_000;
		while (!active.has(1) && Date.now() < deadline1) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(active.has(1), true);

		// Natural-language review intent on PR #2 must classify once, join review:pr:2 (not work), and park waiting on PR #1.
		const intentRes = await app.admit({
			event: "issue_comment",
			deliveryId: "slot-intent-pr-2",
			payload: {
				action: "created",
				repository: { full_name: REPO.full_name },
				installation: { id: 42 },
				issue: {
					number: 2,
					title: "PR #2",
					body: "",
					user: { login: "alice" },
					pull_request: { url: "https://api.github.com/repos/acme/app/pulls/2" },
				},
				comment: { id: 2001, body: "@pig please check this PR", user: { login: "alice", type: "User" } },
			},
		});
		const intentId = Number(intentRes.body.jobId) as TaskId;
		const deadline2 = Date.now() + 5_000;
		while (Date.now() < deadline2) {
			const record = await app.harness.getTask(intentId, BACKGROUND_CONTEXT);
			if (
				record?.state.status === "sleeping" &&
				record.state.signals?.some((s) => s.signal === PoolSlotSignal.name)
			) {
				break;
			}
			await new Promise((r) => setTimeout(r, 15));
		}
		const parkedIntent = await app.harness.getTask(intentId, BACKGROUND_CONTEXT);
		assert.equal(parkedIntent?.state.status, "sleeping");
		assert.equal(
			parkedIntent?.state.signals?.some((s) => s.signal === PoolSlotSignal.name),
			true,
			"intent review must park on PoolSlotSignal",
		);
		assert.equal(
			(await app.getJob(String(intentId), REPO.full_name))?.job.status,
			"waiting",
			"read model must report 'waiting' for pool-parked intent review",
		);
		assert.equal(systemOneCalls, 1);
		assert.equal(active.has(2), false);

		const repoDoc = await app.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.equal(repoDoc?.tailTaskId, null, "review intent must not occupy the serial work lane");
		assert.equal(repoDoc?.lanes?.["review:pr:2"], Number(intentId));

		// Release PR #1 -> PR #2 intent acquires the slot and runs without calling SubQ again.
		active.get(1)!({
			kind: "review",
			briefId: "b1",
			status: "done",
			finalText: "ok",
			review: { summary: "ok", verdict: "comment", findings: [] },
			error: null,
			retryable: false,
		});
		const deadline3 = Date.now() + 5_000;
		while (!active.has(2) && Date.now() < deadline3) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(active.has(2), true);
		active.get(2)!({
			kind: "review",
			briefId: "b2",
			status: "done",
			finalText: "ok",
			review: { summary: "ok", verdict: "comment", findings: [] },
			error: null,
			retryable: false,
		});

		await app.harness.waitForTask(Number(pr1Res.body.jobId) as TaskId, BACKGROUND_CONTEXT);
		const settled = await app.harness.waitForTask(intentId, BACKGROUND_CONTEXT);
		assert.equal(
			settled.state.outcome?.status,
			"completed",
			`unexpected outcome: ${JSON.stringify(settled.state.outcome)}`,
		);
		assert.equal(systemOneCalls, 1, "waking from review slot wait must reuse cached intent");
	} finally {
		await app.shutdown();
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});

test("same-PR work and review serialize while anchored console cancel stays off GitHub", async () => {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-same-pr-and-console-cancel-"));
	const comments: Array<{ issueNumber: number; body: string }> = [];
	const octokit = createMultiPrOctokit(comments) as Octokit & {
		setHeadSha(prNumber: number, sha: string): void;
	};
	const clients: GitHubClients = {
		app: octokit,
		installation: () => octokit,
		installationToken: async () => "ghs_test_token",
	};

	const started: string[] = [];
	const active = new Map<string, (result: RunnerBriefResult) => void>();
	const transport: RunnerBriefTransport = {
		runBrief: (brief, signal) =>
			new Promise<RunnerBriefResult>((resolve) => {
				const key =
					brief.kind === "review" ? `review:${brief.prNumber}` : `work:${brief.checkoutRef}`;
				started.push(key);
				active.set(key, resolve);
				signal?.addEventListener(
					"abort",
					() => {
						if (!active.has(key)) return;
						active.delete(key);
						resolve(
							brief.kind === "review"
								? {
										kind: "review",
										briefId: brief.briefId,
										status: "aborted",
										finalText: "",
										review: null,
										error: "Cancelled",
										retryable: false,
									}
								: {
										...workBriefResult(brief.briefId),
										status: "aborted",
										error: "Cancelled",
									},
						);
					},
					{ once: true },
				);
			}),
		cancelBrief: async () => ({ cancelled: true }),
	};

	const config = baseConfig(workspaceRoot);
	const models = createModels();
	models.setProvider(fauxProvider({ models: [{ id: "faux-1" }] }).provider);
	const app = await createPigRuntime({
		config,
		logger: silentLogger(),
		clients,
		storage: new MemoryStorage(),
		codingHost: { kind: "remote", transport },
		models,
	});
	try {
		// 1. Start work on PR #8, then admit a review on PR #8 AND a review on PR #9.
		const workPr8 = await app.admit({
			event: "issue_comment",
			deliveryId: "same-pr-work-8",
			payload: {
				action: "created",
				repository: { full_name: REPO.full_name },
				installation: { id: 42 },
				issue: {
					number: 8,
					title: "PR #8",
					body: "",
					user: { login: "alice" },
					pull_request: { url: "https://api.github.com/repos/acme/app/pulls/8" },
				},
				comment: { id: 8001, body: "@pig fix lint", user: { login: "alice", type: "User" } },
			},
		});
		const revPr8 = await app.admit({
			event: "issue_comment",
			deliveryId: "same-pr-rev-8",
			payload: {
				action: "created",
				repository: { full_name: REPO.full_name },
				installation: { id: 42 },
				issue: {
					number: 8,
					title: "PR #8",
					body: "",
					user: { login: "alice" },
					pull_request: { url: "https://api.github.com/repos/acme/app/pulls/8" },
				},
				comment: { id: 8002, body: "@pig review", user: { login: "alice", type: "User" } },
			},
		});
		const revPr9 = await app.admit({
			event: "pull_request",
			deliveryId: "other-pr-rev-9",
			payload: {
				action: "opened",
				repository: { full_name: REPO.full_name },
				installation: { id: 42 },
				pull_request: {
					number: 9,
					title: "PR #9",
					user: { login: "alice", type: "User" },
					head: { sha: "sha-pr-9" },
				},
			},
		});

		const deadline1 = Date.now() + 5_000;
		while (!(active.has("work:branch-8") && active.has("review:9")) && Date.now() < deadline1) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(active.has("work:branch-8"), true, "PR #8 work should be active");
		assert.equal(active.has("review:9"), true, "PR #9 review must run concurrently with PR #8 work");
		assert.equal(active.has("review:8"), false, "PR #8 review must wait behind PR #8 work");

		// 2. Dispatch an anchored console cancel for PR #9 -> cancels ONLY PR #9,
		// records reply on JobDoc, and posts ZERO GitHub comments on PR #9.
		const commentsBefore = comments.length;
		const cancelPr9 = await app.dispatch({
			capability: "pig.cancel",
			params: { repo: REPO.full_name, anchor: 9, anchorType: "pull_request" },
			dispatchKey: "console-cancel-pr-9",
			actor: "alice",
			notAfter: null,
			receivedAt: Date.now(),
		});
		assert.equal(cancelPr9.status, 202);
		const cancelId = Number(cancelPr9.body.jobId) as TaskId;
		await app.harness.waitForTask(cancelId, BACKGROUND_CONTEXT);
		const pr9Settled = await app.harness.waitForTask(Number(revPr9.body.jobId) as TaskId, BACKGROUND_CONTEXT);
		assert.equal(pr9Settled.state.outcome?.status, "aborted");
		assert.equal(active.has("work:branch-8"), true, "PR #8 work must survive PR #9 console cancel");

		const cancelDetail = await app.getJob(String(cancelId), REPO.full_name);
		assert.match(cancelDetail?.reply ?? "", /Cancelled 1 job for #9\./);
		assert.equal(
			comments.slice(commentsBefore).some((c) => c.issueNumber === 9),
			false,
			"anchored console cancel must never post a public GitHub comment",
		);

		// 3. Finish PR #8 work -> PR #8 review starts strictly after work completes.
		active.get("work:branch-8")!({
			...workBriefResult("w8", "sha-pr-8"),
			status: "done",
			finalText: "No changes.",
		});
		const deadline2 = Date.now() + 5_000;
		while (!active.has("review:8") && Date.now() < deadline2) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(active.has("review:8"), true);
		assert.ok(started.indexOf("work:branch-8") < started.indexOf("review:8"));
		active.get("review:8")!({
			kind: "review",
			briefId: "r8",
			status: "done",
			finalText: "LGTM",
			review: { summary: "ok", verdict: "comment", findings: [] },
			error: null,
			retryable: false,
		});
		await app.harness.waitForTask(Number(workPr8.body.jobId) as TaskId, BACKGROUND_CONTEXT);
		await app.harness.waitForTask(Number(revPr8.body.jobId) as TaskId, BACKGROUND_CONTEXT);
	} finally {
		await app.shutdown();
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});

test("review burst of 10, 20, and 30 PRs has zero wasted re-park commits, linear total commits, and FIFO slot transfer", async () => {
	async function runBurst(prCount: number) {
		const workspaceRoot = mkdtempSync(join(tmpdir(), `pig-burst-${prCount}-`));
		const comments: Array<{ issueNumber: number; body: string }> = [];
		const octokit = createMultiPrOctokit(comments) as Octokit & {
			setHeadSha(prNumber: number, sha: string): void;
		};
		const clients: GitHubClients = {
			app: octokit,
			installation: () => octokit,
			installationToken: async () => "ghs_test_token",
		};

		const storage = new MemoryStorage();
		let totalCommits = 0;
		let poolParkCommits = 0;
		const originalCommit = storage.commit.bind(storage);
		storage.commit = async (batches, receive, context) => {
			totalCommits += batches.length;
			for (const writes of batches) {
				for (const write of writes) {
					if (write.type === "task") {
						const st = write.value.state;
						const memos = (write.value.memos ?? {}) as Record<string, unknown>;
						if (st.status === "waiting" && st.policy === "any") {
							poolParkCommits += 1;
						} else if (
							st.status === "sleeping" &&
							st.signals?.some((s: { signal: string; key: string }) => {
								if (s.signal !== PoolSlotSignal.name) return false;
								// A signal delivery writes the same sleeping record with the signal memo populated;
								// only count transitions that park the task with an undelivered signal key.
								return memos[`pi.signal.${s.signal}/${s.key}`] === undefined;
							})
						) {
							poolParkCommits += 1;
						}
					}
				}
			}
			return originalCommit(batches, receive, context);
		};

		const startedPrs: number[] = [];
		const activeResolvers = new Map<number, (result: RunnerBriefResult) => void>();
		let inFlight = 0;
		let maxConcurrent = 0;

		const transport: RunnerBriefTransport = {
			runBrief: (brief) =>
				new Promise<RunnerBriefResult>((resolve) => {
					assert.equal(brief.kind, "review");
					startedPrs.push(brief.prNumber);
					inFlight += 1;
					maxConcurrent = Math.max(maxConcurrent, inFlight);
					activeResolvers.set(brief.prNumber, resolve);
				}),
			cancelBrief: async () => ({ cancelled: true }),
		};

		const finishPr = (prNumber: number) => {
			const resolve = activeResolvers.get(prNumber);
			assert.ok(resolve, `expected active brief for PR #${prNumber}`);
			activeResolvers.delete(prNumber);
			inFlight -= 1;
			resolve({
				kind: "review",
				briefId: `brief-${prNumber}`,
				status: "done",
				finalText: "LGTM",
				review: { summary: "Looks good", verdict: "comment", findings: [] },
				error: null,
				retryable: false,
			});
		};

		const waitUntil = async (predicate: () => boolean | Promise<boolean>, label: string) => {
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline) {
				if (await predicate()) return;
				await new Promise((r) => setTimeout(r, 10));
			}
			throw new Error(`Timed out waiting for: ${label}`);
		};

		const config = baseConfig(workspaceRoot);
		config.maxConcurrentReviews = 5;
		const models = createModels();
		models.setProvider(fauxProvider({ models: [{ id: "faux-1" }] }).provider);
		const app = await createPigRuntime({
			config,
			logger: silentLogger(),
			clients,
			storage,
			codingHost: { kind: "remote", transport },
			models,
		});
		try {
			const taskIds: number[] = [];
			const taskIdToPr = new Map<number, number>();
			for (let pr = 1; pr <= prCount; pr++) {
				octokit.setHeadSha(pr, `sha-burst-${pr}`);
				const res = await app.admit({
					event: "pull_request",
					deliveryId: `burst-${prCount}-pr-${pr}`,
					payload: {
						action: "opened",
						repository: { full_name: REPO.full_name },
						installation: { id: 42 },
						pull_request: {
							number: pr,
							title: `PR #${pr}`,
							user: { login: "alice", type: "User" },
							head: { sha: `sha-burst-${pr}` },
						},
					},
				});
				const id = Number(res.body.jobId);
				taskIds.push(id);
				taskIdToPr.set(id, pr);
			}

			// Wait until 5 are running and all remaining (prCount - 5) are parked in poolWaiters.
			const expectedWaiters = prCount - 5;
			await waitUntil(async () => {
				if (inFlight !== 5) return false;
				const repoDoc = await app.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
				return (repoDoc?.poolWaiters?.review?.length ?? 0) === expectedWaiters;
			}, `5 active + ${expectedWaiters} parked`);

			const parkedDoc = await app.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
			const queuedPrOrder = (parkedDoc?.poolWaiters?.review ?? []).map((id) =>
				taskIdToPr.get(id)!,
			);
			assert.equal(queuedPrOrder.length, expectedWaiters);

			// Drain one active review at a time so every completion transfers a slot directly.
			while (startedPrs.length < prCount || activeResolvers.size > 0) {
				const nextToFinish = [...activeResolvers.keys()][0];
				if (nextToFinish === undefined) {
					await new Promise((r) => setTimeout(r, 10));
					continue;
				}
				const expectedStartedBefore = startedPrs.length;
				finishPr(nextToFinish);
				if (expectedStartedBefore < prCount) {
					await waitUntil(
						() => startedPrs.length > expectedStartedBefore,
						`next waiter starts after PR #${nextToFinish}`,
					);
				}
			}

			const settled = await Promise.all(
				taskIds.map((id) => app.harness.waitForTask(id as TaskId, BACKGROUND_CONTEXT)),
			);
			for (const rec of settled) {
				assert.equal(rec.state.outcome?.status, "completed");
			}

			// Verify FIFO order for all parked waiters.
			const startedFromQueue = startedPrs.slice(5);
			assert.deepEqual(startedFromQueue, queuedPrOrder, "parked reviews must start in FIFO order");

			const finalDoc = await app.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
			assert.equal(finalDoc?.activeSlots?.review, undefined);
			assert.equal(finalDoc?.poolWaiters?.review, undefined);
			assert.equal(maxConcurrent, 5);

			const wastedReparkCommits = poolParkCommits - expectedWaiters;
			assert.equal(
				wastedReparkCommits,
				0,
				`expected 0 wasted re-park commits for ${prCount} PRs, got ${wastedReparkCommits}`,
			);
			return { totalCommits, poolParkCommits, wastedReparkCommits };
		} finally {
			await app.shutdown();
			rmSync(workspaceRoot, { recursive: true, force: true });
		}
	}

	const r10 = await runBurst(10);
	const r20 = await runBurst(20);
	const r30 = await runBurst(30);

	assert.equal(r10.wastedReparkCommits, 0);
	assert.equal(r20.wastedReparkCommits, 0);
	assert.equal(r30.wastedReparkCommits, 0);

	// Linear commit scaling: delta(20->30) must match delta(10->20) closely (no quadratic growth).
	const delta10to20 = r20.totalCommits - r10.totalCommits;
	const delta20to30 = r30.totalCommits - r20.totalCommits;
	assert.ok(
		Math.abs(delta20to30 - delta10to20) <= 5,
		`expected linear commit growth (10->20: +${delta10to20}, 20->30: +${delta20to30}; totals: ${r10.totalCommits}, ${r20.totalCommits}, ${r30.totalCommits})`,
	);
});

test("cancelling queued or slot-reserved waiters cleans up poolWaiters and transfers slots without stranding", async () => {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-cancel-waiters-"));
	const comments: Array<{ issueNumber: number; body: string }> = [];
	const octokit = createMultiPrOctokit(comments) as Octokit & {
		setHeadSha(prNumber: number, sha: string): void;
	};
	const clients: GitHubClients = {
		app: octokit,
		installation: () => octokit,
		installationToken: async () => "ghs_test_token",
	};

	const activeResolvers = new Map<number, (result: RunnerBriefResult) => void>();
	const startedPrs: number[] = [];
	const transport: RunnerBriefTransport = {
		runBrief: (brief, signal) =>
			new Promise<RunnerBriefResult>((resolve) => {
				assert.equal(brief.kind, "review");
				startedPrs.push(brief.prNumber);
				activeResolvers.set(brief.prNumber, resolve);
				signal?.addEventListener(
					"abort",
					() => {
						if (!activeResolvers.has(brief.prNumber)) return;
						activeResolvers.delete(brief.prNumber);
						resolve({
							kind: "review",
							briefId: brief.briefId,
							status: "aborted",
							finalText: "",
							review: null,
							error: "Cancelled",
							retryable: false,
						});
					},
					{ once: true },
				);
			}),
		cancelBrief: async () => ({ cancelled: true }),
	};

	const waitUntil = async (predicate: () => boolean | Promise<boolean>, label: string) => {
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			if (await predicate()) return;
			await new Promise((r) => setTimeout(r, 15));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	};

	const config = baseConfig(workspaceRoot);
	config.maxConcurrentReviews = 1;
	const models = createModels();
	models.setProvider(fauxProvider({ models: [{ id: "faux-1" }] }).provider);
	const app = await createPigRuntime({
		config,
		logger: silentLogger(),
		clients,
		storage: new MemoryStorage(),
		codingHost: { kind: "remote", transport },
		models,
	});
	try {
		const taskIds: number[] = [];
		for (let pr = 1; pr <= 4; pr++) {
			octokit.setHeadSha(pr, `sha-cw-${pr}`);
			const res = await app.admit({
				event: "pull_request",
				deliveryId: `cw-pr-${pr}`,
				payload: {
					action: "opened",
					repository: { full_name: REPO.full_name },
					installation: { id: 42 },
					pull_request: {
						number: pr,
						title: `PR #${pr}`,
						user: { login: "alice", type: "User" },
						head: { sha: `sha-cw-${pr}` },
					},
				},
			});
			taskIds.push(Number(res.body.jobId));
		}

		await waitUntil(async () => {
			if (!activeResolvers.has(1)) return false;
			const repoDoc = await app.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
			return (repoDoc?.poolWaiters?.review?.length ?? 0) === 3;
		}, "PR #1 active and PRs #2-#4 parked");

		// 1. Cancel queued PR #2: must abort cleanly and leave PR #3 and PR #4 queued.
		const cancel2 = await app.admit({
			event: "issue_comment",
			deliveryId: "cw-cancel-2",
			payload: {
				action: "created",
				repository: { full_name: REPO.full_name },
				installation: { id: 42 },
				issue: {
					number: 2,
					title: "PR #2",
					body: "",
					user: { login: "alice" },
					pull_request: { url: "https://api.github.com/repos/acme/app/pulls/2" },
				},
				comment: { id: 201, body: "@pig cancel", user: { login: "alice", type: "User" } },
			},
		});
		await app.harness.waitForTask(Number(cancel2.body.jobId) as TaskId, BACKGROUND_CONTEXT);
		const pr2Rec = await app.harness.waitForTask(taskIds[1]! as TaskId, BACKGROUND_CONTEXT);
		assert.equal(pr2Rec.state.outcome?.status, "aborted");

		const docAfterCancel2 = await app.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.deepEqual(docAfterCancel2?.poolWaiters?.review, [taskIds[2]!, taskIds[3]!]);

		// 2. Finish PR #1 -> slot transfers directly to PR #3.
		activeResolvers.get(1)!({
			kind: "review",
			briefId: "b1",
			status: "done",
			finalText: "ok",
			review: { summary: "ok", verdict: "comment", findings: [] },
			error: null,
			retryable: false,
		});
		activeResolvers.delete(1);
		await waitUntil(() => activeResolvers.has(3), "PR #3 acquires slot after PR #1");

		// 3. Cancel active PR #3 -> slot transfers directly to PR #4 without stalling.
		await app.harness.abortTask(taskIds[2]! as TaskId, BACKGROUND_CONTEXT);
		const pr3Rec = await app.harness.waitForTask(taskIds[2]! as TaskId, BACKGROUND_CONTEXT);
		assert.equal(pr3Rec.state.outcome?.status, "aborted");
		await waitUntil(() => activeResolvers.has(4), "PR #4 acquires slot after PR #3 abort");

		activeResolvers.get(4)!({
			kind: "review",
			briefId: "b4",
			status: "done",
			finalText: "ok",
			review: { summary: "ok", verdict: "comment", findings: [] },
			error: null,
			retryable: false,
		});
		activeResolvers.delete(4);
		const pr4Rec = await app.harness.waitForTask(taskIds[3]! as TaskId, BACKGROUND_CONTEXT);
		assert.equal(pr4Rec.state.outcome?.status, "completed");

		assert.deepEqual(startedPrs, [1, 3, 4]);
		const finalDoc = await app.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.equal(finalDoc?.activeSlots?.review, undefined);
		assert.equal(finalDoc?.poolWaiters?.review, undefined);
	} finally {
		await app.shutdown();
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});

test("abnormal holder termination without commitJobUpdate recovers via backstop deadline and drains waiters", async () => {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-backstop-recovery-"));
	const comments: Array<{ issueNumber: number; body: string }> = [];
	const octokit = createMultiPrOctokit(comments) as Octokit & {
		setHeadSha(prNumber: number, sha: string): void;
	};
	const clients: GitHubClients = {
		app: octokit,
		installation: () => octokit,
		installationToken: async () => "ghs_test_token",
	};

	const storage = new MemoryStorage();
	const realClose = storage.close.bind(storage);
	storage.close = async () => {};
	let nowMs = 1_700_000_000_000;
	const activeResolvers = new Map<number, (result: RunnerBriefResult) => void>();
	const transport: RunnerBriefTransport = {
		runBrief: (brief, signal) =>
			new Promise<RunnerBriefResult>((resolve) => {
				assert.equal(brief.kind, "review");
				activeResolvers.set(brief.prNumber, resolve);
				signal?.addEventListener(
					"abort",
					() => {
						if (!activeResolvers.has(brief.prNumber)) return;
						activeResolvers.delete(brief.prNumber);
						resolve({
							kind: "review",
							briefId: brief.briefId,
							status: "aborted",
							finalText: "",
							review: null,
							error: "Aborted",
							retryable: false,
						});
					},
					{ once: true },
				);
			}),
		cancelBrief: async () => ({ cancelled: true }),
	};

	const waitUntil = async (predicate: () => boolean | Promise<boolean>, label: string) => {
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			if (await predicate()) return;
			await new Promise((r) => setTimeout(r, 15));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	};

	const config = baseConfig(workspaceRoot);
	config.maxConcurrentReviews = 1;
	const models = createModels();
	models.setProvider(fauxProvider({ models: [{ id: "faux-1" }] }).provider);

	let pr1Id = 0;
	let pr2Id = 0;
	let pr3Id = 0;

	// Phase 1: PR #1 acquires the single slot; PR #2 and PR #3 park in poolWaiters.
	const app1 = await createPigRuntime({
		config,
		logger: silentLogger(),
		clients,
		storage,
		codingHost: { kind: "remote", transport },
		models,
		now: () => nowMs,
	});
	try {
		for (const pr of [1, 2, 3]) {
			octokit.setHeadSha(pr, `sha-bs-${pr}`);
			const res = await app1.admit({
				event: "pull_request",
				deliveryId: `bs-pr-${pr}`,
				payload: {
					action: "opened",
					repository: { full_name: REPO.full_name },
					installation: { id: 42 },
					pull_request: {
						number: pr,
						title: `PR #${pr}`,
						user: { login: "alice", type: "User" },
						head: { sha: `sha-bs-${pr}` },
					},
				},
			});
			if (pr === 1) pr1Id = Number(res.body.jobId);
			if (pr === 2) pr2Id = Number(res.body.jobId);
			if (pr === 3) pr3Id = Number(res.body.jobId);
		}
		await waitUntil(async () => {
			if (!activeResolvers.has(1)) return false;
			const repoDoc = await app1.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
			return (repoDoc?.poolWaiters?.review?.length ?? 0) === 2;
		}, "PR #1 active and PRs #2-#3 parked");
	} finally {
		await app1.shutdown();
	}

	// Phase 2: Fault PR #1 abnormally (returning from phase without commitJobUpdate) so activeSlots still holds pr1Id.
	const faultRegistry = createRegistry();
	faultRegistry.install({
		name: "pig.job",
		tasks: [
			defineTask<JobTaskInput, { phase: "run" }, JobTaskResult>({
				name: "pig.job",
				version: 1,
				initial: () => ({ phase: "run" }),
				phases: {
					run: async () => {
						// Return without committing durable progress -> pi-durable faults the task.
					},
				},
				abort: async () => {},
			}),
		],
	});
	const faultHarness = await Harness.open(
		storage,
		{ models, registry: faultRegistry, now: () => nowMs, onReport: () => {} },
		BACKGROUND_CONTEXT,
	);
	try {
		faultHarness.resume();
		const faulted = await faultHarness.waitForTask(pr1Id as TaskId, BACKGROUND_CONTEXT);
		assert.equal(faulted.state.outcome?.status, "faulted");
		const staleDoc = await faultHarness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.deepEqual(
			staleDoc?.activeSlots?.review,
			[pr1Id],
			"abnormal fault leaves stale holder in activeSlots",
		);
	} finally {
		await faultHarness.close(BACKGROUND_CONTEXT);
	}

	// Phase 3: Reopen normal runtime and advance clock past POOL_WAIT_BACKSTOP_MS -> waiters recover and drain!
	activeResolvers.clear();
	const app2 = await createPigRuntime({
		config,
		logger: silentLogger(),
		clients,
		storage,
		codingHost: { kind: "remote", transport },
		models,
		now: () => nowMs,
	});
	try {
		nowMs += POOL_WAIT_BACKSTOP_MS + 1;
		app2.harness.resume();

		await waitUntil(() => activeResolvers.has(2), "PR #2 wakes on backstop deadline and claims freed slot");
		activeResolvers.get(2)!({
			kind: "review",
			briefId: "b2",
			status: "done",
			finalText: "ok",
			review: { summary: "ok", verdict: "comment", findings: [] },
			error: null,
			retryable: false,
		});
		activeResolvers.delete(2);

		await waitUntil(() => activeResolvers.has(3), "PR #3 receives transferred slot from PR #2");
		activeResolvers.get(3)!({
			kind: "review",
			briefId: "b3",
			status: "done",
			finalText: "ok",
			review: { summary: "ok", verdict: "comment", findings: [] },
			error: null,
			retryable: false,
		});
		activeResolvers.delete(3);

		const [r2, r3] = await Promise.all([
			app2.harness.waitForTask(pr2Id as TaskId, BACKGROUND_CONTEXT),
			app2.harness.waitForTask(pr3Id as TaskId, BACKGROUND_CONTEXT),
		]);
		assert.equal(r2.state.outcome?.status, "completed");
		assert.equal(r3.state.outcome?.status, "completed");
		const finalDoc = await app2.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.equal(finalDoc?.activeSlots?.review, undefined);
		assert.equal(finalDoc?.poolWaiters?.review, undefined);
	} finally {
		storage.close = realClose;
		await app2.shutdown();
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});

test("poolWaiters helpers are backward-compatible with legacy RepoDoc documents lacking poolWaiters", () => {
	const legacyDoc: RepoDocValue = {
		tailTaskId: null,
		lanes: { "review:pr:1": 10 },
		activeSlots: { review: [10] },
	};
	assert.deepEqual(getPoolWaiters(legacyDoc, "review"), []);
	enqueuePoolWaiter(legacyDoc, "review", 11);
	enqueuePoolWaiter(legacyDoc, "review", 11);
	enqueuePoolWaiter(legacyDoc, "review", 12);
	assert.deepEqual(getPoolWaiters(legacyDoc, "review"), [11, 12]);
	removePoolWaiter(legacyDoc, "review", 11);
	assert.deepEqual(getPoolWaiters(legacyDoc, "review"), [12]);
	const released = releaseTaskScheduling(legacyDoc, 10);
	assert.deepEqual(released, ["review"]);
	assert.equal(legacyDoc.activeSlots.review, undefined);
	assert.deepEqual(legacyDoc.lanes, {});
	assert.deepEqual(getPoolWaiters(legacyDoc, "review"), [12]);
	const releasedWaiter = releaseTaskScheduling(legacyDoc, 12);
	assert.deepEqual(releasedWaiter, []);
	assert.deepEqual(getPoolWaiters(legacyDoc, "review"), []);
});

test("acquireOrParkInPool preserves strict FIFO for live head waiters and prunes dead head waiters when spare capacity appears", async () => {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-fifo-spare-capacity-"));
	const comments: Array<{ issueNumber: number; body: string }> = [];
	const octokit = createMultiPrOctokit(comments) as Octokit & {
		setHeadSha(prNumber: number, sha: string): void;
	};
	const clients: GitHubClients = {
		app: octokit,
		installation: () => octokit,
		installationToken: async () => "ghs_test_token",
	};

	const storage = new MemoryStorage();
	const realClose = storage.close.bind(storage);
	storage.close = async () => {};
	const nowMs = 1_700_000_000_000;
	const startedPrs: number[] = [];
	const activeResolvers = new Map<number, (result: RunnerBriefResult) => void>();
	const transport: RunnerBriefTransport = {
		runBrief: (brief, signal) =>
			new Promise<RunnerBriefResult>((resolve) => {
				assert.equal(brief.kind, "review");
				startedPrs.push(brief.prNumber);
				activeResolvers.set(brief.prNumber, resolve);
				signal?.addEventListener(
					"abort",
					() => {
						if (!activeResolvers.has(brief.prNumber)) return;
						activeResolvers.delete(brief.prNumber);
						resolve({
							kind: "review",
							briefId: brief.briefId,
							status: "aborted",
							finalText: "",
							review: null,
							error: "Aborted",
							retryable: false,
						});
					},
					{ once: true },
				);
			}),
		cancelBrief: async () => ({ cancelled: true }),
	};

	const waitUntil = async (predicate: () => boolean | Promise<boolean>, label: string) => {
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			if (await predicate()) return;
			await new Promise((r) => setTimeout(r, 15));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	};

	const finishPr = (pr: number) => {
		const resolve = activeResolvers.get(pr);
		assert.ok(resolve, `expected active resolver for PR #${pr}`);
		activeResolvers.delete(pr);
		resolve({
			kind: "review",
			briefId: `fifo-${pr}`,
			status: "done",
			finalText: "ok",
			review: { summary: "ok", verdict: "comment", findings: [] },
			error: null,
			retryable: false,
		});
	};

	const config = baseConfig(workspaceRoot);
	config.maxConcurrentReviews = 1;
	const models = createModels();
	models.setProvider(fauxProvider({ models: [{ id: "faux-1" }] }).provider);

	let pr1Id = 0;
	let pr2Id = 0;
	let pr3Id = 0;
	let pr4Id = 0;

	// Case 1 (live-head ordering): PR #1 holds the slot; PR #2 and PR #3 park in FIFO order.
	const app1 = await createPigRuntime({
		config,
		logger: silentLogger(),
		clients,
		storage,
		codingHost: { kind: "remote", transport },
		models,
		now: () => nowMs,
	});
	try {
		for (const pr of [1, 2, 3]) {
			octokit.setHeadSha(pr, `sha-fifo-${pr}`);
			const res = await app1.admit({
				event: "pull_request",
				deliveryId: `fifo-pr-${pr}`,
				payload: {
					action: "opened",
					repository: { full_name: REPO.full_name },
					installation: { id: 42 },
					pull_request: {
						number: pr,
						title: `PR #${pr}`,
						user: { login: "alice", type: "User" },
						head: { sha: `sha-fifo-${pr}` },
					},
				},
			});
			if (pr === 1) pr1Id = Number(res.body.jobId);
			if (pr === 2) pr2Id = Number(res.body.jobId);
			if (pr === 3) pr3Id = Number(res.body.jobId);
		}
		await waitUntil(async () => {
			if (!activeResolvers.has(1)) return false;
			const repoDoc = await app1.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
			return (repoDoc?.poolWaiters?.review?.length ?? 0) === 2;
		}, "PR #1 active and PRs #2-#3 parked");

		// Verify staggered backstop deadlines for PR #2 (index 0) and PR #3 (index 1).
		const rec2 = await app1.harness.getTask(pr2Id as TaskId, BACKGROUND_CONTEXT);
		const rec3 = await app1.harness.getTask(pr3Id as TaskId, BACKGROUND_CONTEXT);
		assert.equal(rec2?.state.status, "sleeping");
		assert.equal(rec3?.state.status, "sleeping");
		assert.equal(rec2.state.until, nowMs + poolWaitBackstopMs(0));
		assert.equal(rec3.state.until, nowMs + poolWaitBackstopMs(1));
	} finally {
		await app1.shutdown();
	}

	// Fault PR #1 abnormally so activeSlots still holds stale pr1Id while poolWaiters has [pr2Id, pr3Id].
	const faultRegistry = createRegistry();
	faultRegistry.install({
		name: "pig.job",
		tasks: [
			defineTask<JobTaskInput, { phase: "run" }, JobTaskResult>({
				name: "pig.job",
				version: 1,
				initial: () => ({ phase: "run" }),
				phases: { run: async () => {} },
				abort: async () => {},
			}),
		],
	});
	const faultHarness1 = await Harness.open(
		storage,
		{ models, registry: faultRegistry, now: () => nowMs, onReport: () => {} },
		BACKGROUND_CONTEXT,
	);
	try {
		faultHarness1.resume();
		const faulted = await faultHarness1.waitForTask(pr1Id as TaskId, BACKGROUND_CONTEXT);
		assert.equal(faulted.state.outcome?.status, "faulted");
	} finally {
		await faultHarness1.close(BACKGROUND_CONTEXT);
	}

	// Reopen without advancing the clock; admit fresh PR #4.
	// PR #4 prunes dead PR #1, MUST transfer the freed slot to live head PR #2 (not jump ahead),
	// and parks at the tail [pr3Id, pr4Id].
	activeResolvers.clear();
	startedPrs.length = 0;
	const app2 = await createPigRuntime({
		config,
		logger: silentLogger(),
		clients,
		storage,
		codingHost: { kind: "remote", transport },
		models,
		now: () => nowMs,
	});
	try {
		octokit.setHeadSha(4, "sha-fifo-4");
		const res4 = await app2.admit({
			event: "pull_request",
			deliveryId: "fifo-pr-4",
			payload: {
				action: "opened",
				repository: { full_name: REPO.full_name },
				installation: { id: 42 },
				pull_request: {
					number: 4,
					title: "PR #4",
					user: { login: "alice", type: "User" },
					head: { sha: "sha-fifo-4" },
				},
			},
		});
		pr4Id = Number(res4.body.jobId);

		await waitUntil(() => activeResolvers.has(2), "live head PR #2 acquires freed slot before fresh PR #4");
		assert.equal(activeResolvers.has(4), false, "fresh PR #4 must not jump ahead of live head PR #2");
		const docAfterPr4 = await app2.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.deepEqual(docAfterPr4?.activeSlots?.review, [pr2Id]);
		assert.deepEqual(docAfterPr4?.poolWaiters?.review, [pr3Id, pr4Id]);

		finishPr(2);
		await waitUntil(() => activeResolvers.has(3), "PR #3 starts next in FIFO order");
		finishPr(3);
		await waitUntil(() => activeResolvers.has(4), "PR #4 starts after PR #3");
		finishPr(4);

		const settled = await Promise.all(
			[pr2Id, pr3Id, pr4Id].map((id) => app2.harness.waitForTask(id as TaskId, BACKGROUND_CONTEXT)),
		);
		for (const rec of settled) {
			assert.equal(rec.state.outcome?.status, "completed");
		}
		assert.deepEqual(startedPrs, [2, 3, 4], "drain order must stay strictly FIFO");

		// Case 2 (dead-head pruning): PR #5 holds slot, PR #6 parks as waiter head.
		// Then PR #6 is aborted (or marked abortRequested) and PR #5 faults abnormally ->
		// fresh PR #7 must prune both dead holder PR #5 and dead/aborting head PR #6 and acquire immediately!
		activeResolvers.clear();
		startedPrs.length = 0;
		let pr5Id = 0;
		let pr6Id = 0;
		for (const pr of [5, 6]) {
			octokit.setHeadSha(pr, `sha-fifo-${pr}`);
			const res = await app2.admit({
				event: "pull_request",
				deliveryId: `fifo-pr-${pr}`,
				payload: {
					action: "opened",
					repository: { full_name: REPO.full_name },
					installation: { id: 42 },
					pull_request: {
						number: pr,
						title: `PR #${pr}`,
						user: { login: "alice", type: "User" },
						head: { sha: `sha-fifo-${pr}` },
					},
				},
			});
			if (pr === 5) pr5Id = Number(res.body.jobId);
			if (pr === 6) pr6Id = Number(res.body.jobId);
		}
		await waitUntil(async () => {
			if (!activeResolvers.has(5)) return false;
			const repoDoc = await app2.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
			return (repoDoc?.poolWaiters?.review?.length ?? 0) === 1;
		}, "PR #5 active and PR #6 parked as waiter head");

		// Shut down app2 cleanly before faulting PR #5 and marking PR #6 abortRequested/terminal in storage.
		await app2.shutdown();

		const faultHarness2 = await Harness.open(
			storage,
			{ models, registry: faultRegistry, now: () => nowMs, onReport: () => {} },
			BACKGROUND_CONTEXT,
		);
		try {
			// Request abort on parked PR #6 (so it stays in poolWaiters while abortRequested/terminal)
			// and fault active PR #5 so activeSlots still contains pr5Id.
			await faultHarness2.abortTask(pr6Id as TaskId, BACKGROUND_CONTEXT);
			faultHarness2.resume();
			const [r5, r6] = await Promise.all([
				faultHarness2.waitForTask(pr5Id as TaskId, BACKGROUND_CONTEXT),
				faultHarness2.waitForTask(pr6Id as TaskId, BACKGROUND_CONTEXT),
			]);
			assert.equal(r5.state.outcome?.status, "faulted");
			assert.equal(r6.state.outcome?.status, "faulted");
			const staleDoc = await faultHarness2.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
			assert.deepEqual(staleDoc?.activeSlots?.review, [pr5Id]);
			assert.deepEqual(staleDoc?.poolWaiters?.review, [pr6Id]);
		} finally {
			await faultHarness2.close(BACKGROUND_CONTEXT);
		}

		// Reopen runtime without advancing clock; admit fresh PR #7.
		// PR #7 must drop dead head PR #6 and acquire immediately instead of stalling!
		activeResolvers.clear();
		startedPrs.length = 0;
		const app3 = await createPigRuntime({
			config,
			logger: silentLogger(),
			clients,
			storage,
			codingHost: { kind: "remote", transport },
			models,
			now: () => nowMs,
		});
		try {
			octokit.setHeadSha(7, "sha-fifo-7");
			const res7 = await app3.admit({
				event: "pull_request",
				deliveryId: "fifo-pr-7",
				payload: {
					action: "opened",
					repository: { full_name: REPO.full_name },
					installation: { id: 42 },
					pull_request: {
						number: 7,
						title: "PR #7",
						user: { login: "alice", type: "User" },
						head: { sha: "sha-fifo-7" },
					},
				},
			});
			const pr7Id = Number(res7.body.jobId);
			await waitUntil(() => activeResolvers.has(7), "fresh PR #7 prunes dead head PR #6 and acquires immediately");
			const docDuring7 = await app3.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
			assert.deepEqual(docDuring7?.activeSlots?.review, [pr7Id]);
			assert.equal(docDuring7?.poolWaiters?.review, undefined);
			finishPr(7);
			const r7 = await app3.harness.waitForTask(pr7Id as TaskId, BACKGROUND_CONTEXT);
			assert.equal(r7.state.outcome?.status, "completed");
		} finally {
			await app3.shutdown();
		}
	} finally {
		storage.close = realClose;
		await app2.shutdown();
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});

test("poolWaitBackstopMs staggers by queue position and pool array setters are no-ops when unchanged", () => {
	assert.equal(POOL_WAIT_BACKSTOP_MS, 5 * 60_000);
	assert.equal(poolWaitBackstopMs(0), POOL_WAIT_BACKSTOP_MS);
	assert.equal(poolWaitBackstopMs(1), 2 * POOL_WAIT_BACKSTOP_MS);
	assert.equal(poolWaitBackstopMs(2), 3 * POOL_WAIT_BACKSTOP_MS);
	assert.equal(poolWaitBackstopMs(100), MAX_POOL_WAIT_BACKSTOP_MS);

	let writes = 0;
	const trackWrites = <T extends Record<string, unknown>>(obj: T): T =>
		new Proxy(obj, {
			set(target, prop, value) {
				writes += 1;
				(target as Record<PropertyKey, unknown>)[prop] = value;
				return true;
			},
			deleteProperty(target, prop) {
				writes += 1;
				delete (target as Record<PropertyKey, unknown>)[prop];
				return true;
			},
		});

	const doc: RepoDocValue = trackWrites({
		tailTaskId: null,
		lanes: {},
		activeSlots: trackWrites({ review: [10, 11] }),
		poolWaiters: trackWrites({ review: [12, 13] }),
	});

	writes = 0;
	setPoolSlots(doc, "review", [10, 11]);
	setPoolWaiters(doc, "review", [12, 13]);
	enqueuePoolWaiter(doc, "review", 12);
	enqueuePoolWaiter(doc, "review", 13);
	setPoolSlots(doc, "work", []);
	setPoolWaiters(doc, "work", []);
	assert.equal(writes, 0, "identical pool slots/waiters must not dirty RepoDoc");

	setPoolSlots(doc, "review", [10]);
	assert.equal(writes, 1);
	enqueuePoolWaiter(doc, "review", 14);
	assert.equal(writes, 2);
	assert.deepEqual(getPoolWaiters(doc, "review"), [12, 13, 14]);
});

test("transferFreedPoolSlots prunes faulted holders so healthy completion transfers all freed slots immediately", async () => {
	const workspaceRoot = mkdtempSync(join(tmpdir(), "pig-transfer-prunes-faulted-"));
	const comments: Array<{ issueNumber: number; body: string }> = [];
	const octokit = createMultiPrOctokit(comments) as Octokit & {
		setHeadSha(prNumber: number, sha: string): void;
	};
	const clients: GitHubClients = {
		app: octokit,
		installation: () => octokit,
		installationToken: async () => "ghs_test_token",
	};

	const storage = new MemoryStorage();
	const realClose = storage.close.bind(storage);
	storage.close = async () => {};
	const nowMs = 1_700_000_000_000;
	const activeResolvers = new Map<number, (result: RunnerBriefResult) => void>();
	const transport: RunnerBriefTransport = {
		runBrief: (brief, signal) =>
			new Promise<RunnerBriefResult>((resolve) => {
				assert.equal(brief.kind, "review");
				activeResolvers.set(brief.prNumber, resolve);
				signal?.addEventListener(
					"abort",
					() => {
						if (!activeResolvers.has(brief.prNumber)) return;
						activeResolvers.delete(brief.prNumber);
						resolve({
							kind: "review",
							briefId: brief.briefId,
							status: "aborted",
							finalText: "",
							review: null,
							error: "Aborted",
							retryable: false,
						});
					},
					{ once: true },
				);
			}),
		cancelBrief: async () => ({ cancelled: true }),
	};

	const waitUntil = async (predicate: () => boolean | Promise<boolean>, label: string) => {
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			if (await predicate()) return;
			await new Promise((r) => setTimeout(r, 15));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	};

	const finishPr = (pr: number) => {
		const resolve = activeResolvers.get(pr);
		assert.ok(resolve, `expected active resolver for PR #${pr}`);
		activeResolvers.delete(pr);
		resolve({
			kind: "review",
			briefId: `prune-${pr}`,
			status: "done",
			finalText: "ok",
			review: { summary: "ok", verdict: "comment", findings: [] },
			error: null,
			retryable: false,
		});
	};

	const config = baseConfig(workspaceRoot);
	config.maxConcurrentReviews = 2;
	const models = createModels();
	models.setProvider(fauxProvider({ models: [{ id: "faux-1" }] }).provider);

	let pr1Id = 0;
	let pr2Id = 0;
	let pr3Id = 0;
	let pr4Id = 0;

	// Phase 1: PR #1 and PR #2 hold the 2 slots; PR #3 and PR #4 park in poolWaiters.
	const app1 = await createPigRuntime({
		config,
		logger: silentLogger(),
		clients,
		storage,
		codingHost: { kind: "remote", transport },
		models,
		now: () => nowMs,
	});
	try {
		for (const pr of [1, 2, 3, 4]) {
			octokit.setHeadSha(pr, `sha-prune-${pr}`);
			const res = await app1.admit({
				event: "pull_request",
				deliveryId: `prune-pr-${pr}`,
				payload: {
					action: "opened",
					repository: { full_name: REPO.full_name },
					installation: { id: 42 },
					pull_request: {
						number: pr,
						title: `PR #${pr}`,
						user: { login: "alice", type: "User" },
						head: { sha: `sha-prune-${pr}` },
					},
				},
			});
			if (pr === 1) pr1Id = Number(res.body.jobId);
			if (pr === 2) pr2Id = Number(res.body.jobId);
			if (pr === 3) pr3Id = Number(res.body.jobId);
			if (pr === 4) pr4Id = Number(res.body.jobId);
		}
		await waitUntil(async () => {
			if (!activeResolvers.has(1) || !activeResolvers.has(2)) return false;
			const repoDoc = await app1.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
			return (repoDoc?.poolWaiters?.review?.length ?? 0) === 2;
		}, "PRs #1-#2 active and PRs #3-#4 parked");
	} finally {
		await app1.shutdown();
	}

	// Phase 2: Fault PR #1 abnormally while keeping PR #2 running so activeSlots retains [pr1Id, pr2Id].
	const faultRegistry = createRegistry();
	faultRegistry.install({
		name: "pig.job",
		tasks: [
			defineTask<JobTaskInput, { phase: "run" }, JobTaskResult>({
				name: "pig.job",
				version: 1,
				initial: () => ({ phase: "run" }),
				phases: {
					run: async (task, _runtime, context) => {
						if (Number(task.id) === pr1Id) {
							return;
						}
						await new Promise<void>((resolve) => {
							if (context.abortSignal?.aborted) {
								resolve();
								return;
							}
							context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
						});
					},
				},
				abort: async () => {},
			}),
		],
	});
	const faultHarness = await Harness.open(
		storage,
		{ models, registry: faultRegistry, now: () => nowMs, onReport: () => {} },
		BACKGROUND_CONTEXT,
	);
	try {
		faultHarness.resume();
		const faulted = await faultHarness.waitForTask(pr1Id as TaskId, BACKGROUND_CONTEXT);
		assert.equal(faulted.state.outcome?.status, "faulted");
		const staleDoc = await faultHarness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.deepEqual(staleDoc?.activeSlots?.review, [pr1Id, pr2Id]);
		assert.deepEqual(staleDoc?.poolWaiters?.review, [pr3Id, pr4Id]);
	} finally {
		await faultHarness.close(BACKGROUND_CONTEXT);
	}

	// Phase 3: Reopen without advancing the clock; healthy completion of PR #2 must prune faulted PR #1
	// and immediately transfer BOTH freed slots to PR #3 and PR #4.
	activeResolvers.clear();
	const app2 = await createPigRuntime({
		config,
		logger: silentLogger(),
		clients,
		storage,
		codingHost: { kind: "remote", transport },
		models,
		now: () => nowMs,
	});
	try {
		await waitUntil(() => activeResolvers.has(2), "PR #2 resumes running");
		finishPr(2);

		await waitUntil(
			() => activeResolvers.has(3) && activeResolvers.has(4),
			"both PR #3 and PR #4 immediately receive freed slots after PR #2 completes",
		);
		const activeDoc = await app2.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.deepEqual(activeDoc?.activeSlots?.review, [pr3Id, pr4Id]);
		assert.equal(activeDoc?.poolWaiters?.review, undefined);

		finishPr(3);
		finishPr(4);
		const [r2, r3, r4] = await Promise.all([
			app2.harness.waitForTask(pr2Id as TaskId, BACKGROUND_CONTEXT),
			app2.harness.waitForTask(pr3Id as TaskId, BACKGROUND_CONTEXT),
			app2.harness.waitForTask(pr4Id as TaskId, BACKGROUND_CONTEXT),
		]);
		assert.equal(r2.state.outcome?.status, "completed");
		assert.equal(r3.state.outcome?.status, "completed");
		assert.equal(r4.state.outcome?.status, "completed");

		const finalDoc = await app2.harness.snapshot(RepoDoc, REPO.full_name, BACKGROUND_CONTEXT);
		assert.equal(finalDoc?.activeSlots?.review, undefined);
		assert.equal(finalDoc?.poolWaiters?.review, undefined);
	} finally {
		storage.close = realClose;
		await app2.shutdown();
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});

function createWorkPreflightContext(options: {
	jobId: string;
	request: WorkJobRequest;
	octokit: Octokit;
	onPrompt?: (prompt: string) => void;
}): CodingJobContext {
	return {
		job: {
			id: options.jobId,
			installationId: 42,
			repo: REPO.full_name,
			kind: "work",
			attempts: 1,
			maxAttempts: 1,
			createdAt: Date.now(),
		},
		request: options.request,
		repoInfo: {
			owner: "acme",
			name: "app",
			fullName: REPO.full_name,
			defaultBranch: REPO.default_branch,
			archived: false,
		},
		config: {
			review: { auto: false, maxDiffBytes: 100_000, instructions: "" },
			work: { branchPrefix: "pig/", allowWorkflowChanges: false, instructions: "" },
			permissions: { allow: [] },
		} as unknown as CodingJobContext["config"],
		octokit: options.octokit,
		appSlug: "pig",
		appId: 1,
		logger: silentLogger(),
		signal: new AbortController().signal,
		checkpoint: null,
		setCheckpoint: async () => {},
		setProgressAnchor: () => {},
		cancelRepositoryJobs: async () => ({ cancelled: 0, running: 0 }),
		addEvent: async () => {},
		settings: { model: null, thinking: null, timeoutMs: 60_000 },
		brief: {
			remoteUrl: "https://github.com/acme/app.git",
			model: { provider: "faux", id: "faux-1" } as unknown as CodingJobContext["brief"]["model"],
			reviewDiff: "checkout-file",
			workInstructions: "",
			reviewInstructions: "",
			getGitToken: async () => "fake-token",
			runWorkBrief: async (brief) => {
				options.onPrompt?.(brief.prompt);
				return {
					...workBriefResult(brief.briefId, "base-sha"),
					status: "done",
					finalText: "No changes needed.",
				};
			},
			runReviewBrief: async () => {
				throw new Error("Unexpected review brief");
			},
		},
	};
}

test("new generated work job skips issues.get and issues.listComments during preflight", async () => {
	let capturedPrompt = "";
	const calls: string[] = [];
	const octokit = {
		issues: {
			listForRepo: async () => {
				calls.push("issues.listForRepo");
				return { data: [] };
			},
			create: async (params: { title: string; body: string }) => {
				calls.push("issues.create");
				return {
					data: {
						number: 70,
						html_url: "https://github.com/acme/app/issues/70",
						title: params.title,
						body: params.body,
					},
				};
			},
			get: async () => {
				throw new Error("issues.get must not be called for a newly created anchor issue");
			},
			listComments: async () => {
				throw new Error("issues.listComments must not be called for a newly created anchor issue");
			},
		},
		users: {
			getByUsername: async () => ({ data: { id: 987654321, login: "pig[bot]" } }),
		},
	} as unknown as Octokit;

	const context = createWorkPreflightContext({
		jobId: "job-new-anchor-1",
		request: generatedRequest() as WorkJobRequest,
		octokit,
		onPrompt: (prompt) => {
			capturedPrompt = prompt;
		},
	});

	await runWorkJob(context);

	assert.deepEqual(calls, ["issues.listForRepo", "issues.create"]);
	assert.match(capturedPrompt, /GitHub issue #70 "Console request"/);
	assert.match(capturedPrompt, /Add a generated file/);
	assert.match(capturedPrompt, /<!-- pig-anchor-job-new-anchor-1 -->/);
});

test("existing-anchor retry skips issues.get, fetches comments, and includes human comments in the prompt", async () => {
	const jobId = "job-existing-anchor-1";
	let capturedPrompt = "";
	const calls: string[] = [];
	const octokit = {
		issues: {
			listForRepo: async () => {
				calls.push("issues.listForRepo");
				return {
					data: [
						{
							number: 71,
							title: "Console request",
							body: `Add a generated file\n\n_Requested by @alice through the PiG console._\n<!-- pig-anchor-${jobId} -->`,
							state: "open",
							user: { login: "pig[bot]" },
						},
					],
				};
			},
			create: async () => {
				throw new Error("issues.create must not be called when an anchor already exists");
			},
			get: async () => {
				throw new Error("issues.get must not be called when an anchor was resolved via listForRepo");
			},
			listComments: async (params: { issue_number: number }) => {
				calls.push(`issues.listComments:${params.issue_number}`);
				return {
					data: [
						{ id: 1, user: { login: "pig[bot]" }, body: "Working on it..." },
						{ id: 2, user: { login: "bob" }, body: "Please include a unit test too." },
					],
				};
			},
		},
		users: {
			getByUsername: async () => ({ data: { id: 987654321, login: "pig[bot]" } }),
		},
	} as unknown as Octokit;

	const context = createWorkPreflightContext({
		jobId,
		request: generatedRequest() as WorkJobRequest,
		octokit,
		onPrompt: (prompt) => {
			capturedPrompt = prompt;
		},
	});

	await runWorkJob(context);

	assert.deepEqual(calls, ["issues.listForRepo", "issues.listComments:71"]);
	assert.match(capturedPrompt, /GitHub issue #71 "Console request"/);
	assert.match(capturedPrompt, /@bob: Please include a unit test too\./);
	assert.doesNotMatch(capturedPrompt, /Working on it/);
});

test("closed existing anchor throws PermanentJobError without calling listComments, while issue-sourced jobs still call get and listComments", async () => {
	const closedJobId = "job-closed-anchor-1";
	const closedOctokit = {
		issues: {
			listForRepo: async () => ({
				data: [
					{
						number: 72,
						title: "Console request",
						body: `Add a generated file\n\n<!-- pig-anchor-${closedJobId} -->`,
						state: "closed",
						user: { login: "pig[bot]" },
					},
				],
			}),
			listComments: async () => {
				throw new Error("issues.listComments must not be called for a closed anchor issue");
			},
			get: async () => {
				throw new Error("issues.get must not be called for a closed anchor issue");
			},
		},
		users: {
			getByUsername: async () => ({ data: { id: 987654321, login: "pig[bot]" } }),
		},
	} as unknown as Octokit;

	const closedContext = createWorkPreflightContext({
		jobId: closedJobId,
		request: generatedRequest() as WorkJobRequest,
		octokit: closedOctokit,
	});

	await assert.rejects(
		() => runWorkJob(closedContext),
		(error: unknown) => error instanceof PermanentJobError && /closed/i.test(error.message),
	);

	const issueCalls: string[] = [];
	const issueOctokit = {
		issues: {
			get: async (params: { issue_number: number }) => {
				issueCalls.push(`issues.get:${params.issue_number}`);
				return {
					data: {
						number: params.issue_number,
						title: "An issue",
						body: "Please add a file.",
						state: "open",
						user: { login: "alice" },
					},
				};
			},
			listComments: async (params: { issue_number: number }) => {
				issueCalls.push(`issues.listComments:${params.issue_number}`);
				return { data: [] };
			},
		},
		users: {
			getByUsername: async () => ({ data: { id: 987654321, login: "pig[bot]" } }),
		},
	} as unknown as Octokit;

	const issueContext = createWorkPreflightContext({
		jobId: "job-issue-source-1",
		request: workRequest() as WorkJobRequest,
		octokit: issueOctokit,
	});

	await runWorkJob(issueContext);

	assert.deepEqual(issueCalls.sort(), ["issues.get:7", "issues.listComments:7"]);
});
