import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import type { AppConfig } from "../src/config.ts";
import type { CodingHostAdapter } from "../src/durable/coding-host.ts";
import { JobDoc, emptyJobDoc, type JobDocValue } from "../src/durable/docs.ts";
import {
	ackAndResolveSettings,
	authorizeRepository,
	buildBaseContext,
	buildCodingContext,
	createInstallationTokenLookup,
	jobInstructions,
	resolveSettings,
	runHandler,
	type PreparedJob,
} from "../src/durable/job-preparation.ts";
import type { JobRuntime, JobTask, JobTx } from "../src/durable/job-scheduling.ts";
import { CODING_NEEDS_HOST_MESSAGE } from "../src/durable/task-types.ts";
import type { GitHubClient, GitHubClients } from "../src/github/app.ts";
import type { RepositoryInfo } from "../src/github/repo.ts";
import { PermanentJobError } from "../src/jobs/errors.ts";
import type { JobRequest } from "../src/jobs/types.ts";
import type { Logger } from "../src/logger.ts";
import { defaultRepoConfig } from "../src/repo-config.ts";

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

function makeTestModels() {
	const models = createModels();
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("ok")]);
	models.setProvider(faux.provider);
	const ref = `${faux.models[0]!.provider}/${faux.models[0]!.id}`;
	return { models, model: faux.models[0]!, ref };
}

function makeRepoInfo(overrides?: Partial<RepositoryInfo>): RepositoryInfo {
	return {
		owner: "acme",
		name: "app",
		fullName: "acme/app",
		defaultBranch: "main",
		archived: false,
		...overrides,
	};
}

const EMPTY_TRIGGER = {
	commentId: 1,
	commentBody: "@pig fix the bug",
	commentAuthor: "octocat",
	reviewComment: null,
};

function makeWorkRequest(): JobRequest {
	return {
		kind: "work",
		origin: "github",
		actor: "octocat",
		target: "new",
		source: { type: "issue", number: 7, title: "Issue 7" },
		trigger: EMPTY_TRIGGER,
		receivedAt: 1_000,
		instructions: "fix the bug",
	};
}

function makeTask(request: JobRequest): JobTask {
	return {
		id: 42 as TaskId,
		input: {
			installationId: 9,
			repo: "acme/app",
			request,
			idempotencyKey: "idem-42",
			maxAttempts: 3,
			previousTaskId: null,
			createdAt: 1_000,
		},
		state: {
			status: "running",
			checkpoint: { phase: "run", previousTaskId: null, attempt: 1 },
		},
	} as unknown as JobTask;
}

test("createInstallationTokenLookup uses clients.installationToken when available and caches fallback exchanges", async () => {
	const directCalls: number[] = [];
	const directLookup = createInstallationTokenLookup({
		app: {} as GitHubClient,
		installation: () => ({}) as GitHubClient,
		installationToken: async (id: number) => {
			directCalls.push(id);
			return `direct-${id}`;
		},
	});
	assert.equal(await directLookup(11), "direct-11");
	assert.deepEqual(directCalls, [11]);

	let exchangeCount = 0;
	const fallbackLookup = createInstallationTokenLookup({
		app: {
			request: async (_route: string, params: { installation_id: number }) => {
				exchangeCount += 1;
				return {
					data: {
						token: `exchanged-${params.installation_id}-${exchangeCount}`,
						expires_at: new Date(Date.now() + 3_600_000).toISOString(),
					},
				};
			},
		} as unknown as GitHubClient,
		installation: () => ({}) as GitHubClient,
	} as GitHubClients);

	const first = await fallbackLookup(22);
	const second = await fallbackLookup(22);
	const other = await fallbackLookup(33);
	assert.equal(first, "exchanged-22-1");
	assert.equal(second, "exchanged-22-1");
	assert.equal(other, "exchanged-33-2");
	assert.equal(exchangeCount, 2);
});

test("resolveSettings clamps timeout, skips model when not needed, and converts ModelResolutionError to PermanentJobError", async () => {
	const { models, ref } = makeTestModels();
	const repoConfig = defaultRepoConfig();
	repoConfig.agent.timeoutMinutes = 60;

	const noModel = await resolveSettings(
		{ config: { jobTimeoutMs: 120_000, model: undefined, thinking: undefined }, models },
		repoConfig,
		false,
	);
	assert.equal(noModel.model, null);
	assert.deepEqual(noModel.settings, { model: null, thinking: null, timeoutMs: 120_000 });

	const resolved = await resolveSettings(
		{ config: { jobTimeoutMs: 900_000, model: ref, thinking: "medium" }, models },
		repoConfig,
		true,
	);
	assert.ok(resolved.model);
	assert.deepEqual(resolved.settings.model, { provider: "faux", modelId: "faux-1" });
	assert.equal(resolved.settings.thinking, "medium");
	assert.equal(resolved.settings.timeoutMs, 900_000);

	await assert.rejects(
		() =>
			resolveSettings(
				{
					config: {
						jobTimeoutMs: 900_000,
						model: "missing-provider/missing-model",
						thinking: undefined,
					},
					models,
				},
				repoConfig,
				true,
			),
		PermanentJobError,
	);
});

test("jobInstructions toggles web tools guidance for work and review jobs", () => {
	const reviewWithoutWeb = jobInstructions("review", false);
	const reviewWithWeb = jobInstructions("review", true);
	assert.match(reviewWithoutWeb, /rigorous reviewer/);
	assert.doesNotMatch(reviewWithoutWeb, /web_search/);
	assert.match(reviewWithWeb, /web_search and web_fetch/);

	const workWithoutWeb = jobInstructions("work", false);
	const workWithWeb = jobInstructions("work", true);
	assert.match(workWithoutWeb, /autonomous coding agent/);
	assert.doesNotMatch(workWithoutWeb, /web_search/);
	assert.match(workWithWeb, /web_search and web_fetch/);
});

test("authorizeRepository skips collaborator lookup for auto reviews and rejects archived repos", async () => {
	let permissionCalls = 0;
	const octokit = {
		repos: {
			getCollaboratorPermissionLevel: async () => {
				permissionCalls += 1;
				return { data: { permission: "write" } };
			},
		},
	} as unknown as GitHubClient;

	const autoReviewTask = makeTask({
		kind: "review",
		origin: "github",
		actor: "external-user",
		auto: true,
		source: { type: "pull_request", number: 5, title: "PR 5" },
		trigger: EMPTY_TRIGGER,
		receivedAt: 1_000,
		headSha: "abc123",
		focus: null,
	});

	const authorized = await authorizeRepository(
		{
			clients: { installation: () => octokit },
			repoMetadataLoader: { get: async () => makeRepoInfo() },
			configLoader: { get: async () => defaultRepoConfig() },
			logger: silentLogger(),
		},
		autoReviewTask,
	);
	assert.equal(permissionCalls, 0);
	assert.equal(authorized.repoInfo.fullName, "acme/app");

	await assert.rejects(
		() =>
			authorizeRepository(
				{
					clients: { installation: () => octokit },
					repoMetadataLoader: { get: async () => makeRepoInfo({ archived: true }) },
					configLoader: { get: async () => defaultRepoConfig() },
					logger: silentLogger(),
				},
				makeTask(makeWorkRequest()),
			),
		(error: unknown) =>
			error instanceof PermanentJobError && /archived/i.test(error.message),
	);
});

test("ackAndResolveSettings skips ack and model resolution without a coding host and prioritizes settings errors", async () => {
	const { models } = makeTestModels();
	const repoConfig = defaultRepoConfig();
	const updates: string[] = [];

	const noHostResult = await ackAndResolveSettings(
		{ config: { jobTimeoutMs: 60_000, model: "missing/model", thinking: undefined }, models },
		{ canRunCoding: () => false },
		repoConfig,
		makeWorkRequest(),
		{
			update: async (text) => {
				updates.push(text);
				return true;
			},
		},
	);
	assert.equal(noHostResult.model, null);
	assert.deepEqual(updates, []);

	await assert.rejects(
		() =>
			ackAndResolveSettings(
				{ config: { jobTimeoutMs: 60_000, model: "missing/model", thinking: undefined }, models },
				{ canRunCoding: () => true },
				repoConfig,
				makeWorkRequest(),
				{
					update: async () => {
						throw new Error("ack failed");
					},
				},
			),
		PermanentJobError,
	);
});

test("buildBaseContext, buildCodingContext, and runHandler wire checkpoints, events, and no-coding-host fallback", async () => {
	const jobDoc: JobDocValue = emptyJobDoc();
	const debugLogs: string[] = [];
	const logger: Logger = {
		debug: (msg) => debugLogs.push(msg),
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => logger,
	};
	const tx = {
		async doc(def: unknown) {
			assert.equal(def, JobDoc);
			return jobDoc;
		},
	} as unknown as JobTx;
	const runtime = {
		now: () => 12_345,
		signal: new AbortController().signal,
		async commit(fn: (t: JobTx, current: JobTask) => Promise<unknown>) {
			return fn(tx, task);
		},
	} as unknown as JobRuntime;

	const request = makeWorkRequest();
	const task = makeTask(request);
	const prepared: PreparedJob = {
		octokit: {} as GitHubClient,
		repoInfo: makeRepoInfo(),
		repoConfig: defaultRepoConfig(),
		settings: { model: null, thinking: null, timeoutMs: 60_000 },
		resolvedModel: null,
		jobDoc,
	};

	let anchorNumber: number | null = null;
	const base = buildBaseContext(
		{
			config: { appSlug: "pig", appId: 1 },
			logger,
			cancelRepoJobs: async () => ({ cancelled: 0, running: 0 }),
		},
		task,
		runtime,
		BACKGROUND_CONTEXT,
		prepared,
		{
			setIssueNumber: (n) => {
				anchorNumber = n;
			},
		},
		request,
	);

	await base.setCheckpoint({ step: "pushed" });
	assert.deepEqual(base.checkpoint, { step: "pushed" });
	assert.deepEqual(jobDoc.checkpoint, { step: "pushed" });
	assert.equal(jobDoc.updatedAt, 12_345);

	await base.addEvent("debug", "noisy detail");
	assert.deepEqual(debugLogs, ["noisy detail"]);
	assert.equal(jobDoc.events.length, 0);

	await base.addEvent("info", "visible event");
	assert.equal(jobDoc.events.length, 1);

	base.setProgressAnchor(99);
	assert.equal(anchorNumber, 99);

	const noCodingHost: CodingHostAdapter = {
		canRunCoding: () => false,
		openAttemptSession: async () => null,
		createBriefRunner: () => {
			throw new Error("should not be called");
		},
		cleanupAttempt: async () => {},
		abortAttempt: async () => {},
	};

	assert.throws(
		() =>
			buildCodingContext(
				base,
				{
					config: { appSlug: "pig", appId: 1 } as AppConfig,
					logger,
					harness: {} as Harness,
					cancelRepoJobs: async () => ({ cancelled: 0, running: 0 }),
				},
				noCodingHost,
				async () => "tok",
				task,
				runtime,
				BACKGROUND_CONTEXT,
				prepared,
				null,
			),
		PermanentJobError,
	);

	const downgrade = await runHandler(
		{
			config: { appSlug: "pig", appId: 1 } as AppConfig,
			logger,
			harness: {} as Harness,
			cancelRepoJobs: async () => ({ cancelled: 0, running: 0 }),
		},
		noCodingHost,
		async () => "tok",
		task,
		runtime,
		BACKGROUND_CONTEXT,
		prepared,
		{ setIssueNumber: () => {} },
		null,
		request,
	);
	assert.equal(downgrade.comment, CODING_NEEDS_HOST_MESSAGE);
	assert.deepEqual(downgrade.result, { needsCodingHost: true, intent: "work" });
});
