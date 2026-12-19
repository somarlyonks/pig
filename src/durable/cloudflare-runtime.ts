import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	Harness,
	createRegistry,
	type Report,
	type Storage,
	type Wake,
} from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import type { AppConfig } from "../config.ts";
import type { GitHubClients } from "../github/app.ts";
import { RepoConfigLoader } from "../github/repo-config.ts";
import type { RunnerBriefTransport } from "../jobs/brief.ts";
import type { PigApp } from "./runtime-types.ts";
import type { Logger } from "../logger.ts";
import { dispatchCommand } from "../dispatch/admit.ts";
import type { AdmissionPlan } from "../webhooks/plan.ts";
import {
	admissionNotice,
	admitWebhook,
	type AdmissionDecision,
} from "./admission.ts";
import { nextAlarmForTasks } from "./alarm.ts";
import {
	countActiveJobs,
	cancelJobsForRepo,
	findJobByCommandKey,
	getJobDetail,
	listJobsForRepo,
} from "./inspect.ts";
import { boundedStreamTimeoutMs, harnessSettings } from "./harness-policy.ts";
import { createJobTask } from "./job-task.ts";
import { createRemoteBriefRunner } from "./remote-brief.ts";
import { createModelRuntime } from "./models.ts";
import { wrapModelsWithCacheRetention } from "./prompt-cache.ts";
import {
	CODING_NEEDS_HOST_MESSAGE,
	JOB_TASK_NAME,
	ORCHESTRATION_TASK_NAME,
} from "./task-types.ts";

export interface CloudflareRuntimeOptions {
	storage: Storage;
	config: AppConfig;
	clients: GitHubClients;
	logger: Logger;
	/** Present only when this Worker accepts an outbound runner, which is also its coding host. */
	runner?: RunnerBriefTransport;
	remoteUrlForRepo?: (repo: string) => string;
	configLoader?: RepoConfigLoader;
	/** Injected models (tests); defaults to the configured model gateway. */
	models?: Models;
	decisionFetch?: typeof globalThis.fetch;
	now?: () => number;
	onWake?: (wake: Wake) => void;
	onReport?: (report: Report) => void;
	recoveryMs?: number;
}

export interface CloudflareRuntime extends PigApp {
	nextAlarm(now?: number): Promise<number | undefined>;
	wake(): Wake;
	resume(): void;
}

/**
 * One runtime for both Cloudflare modes. With a runner the Durable Object is a
 * coding host's brain: it admits, orchestrates, and publishes, while the runner
 * executes briefs. Without one it still admits, authorizes, and answers, and a
 * request that needs code ends with a notice.
 */
export async function createCloudflareRuntime(
	options: CloudflareRuntimeOptions,
): Promise<CloudflareRuntime> {
	const { config, logger } = options;
	const registry = createRegistry();
	const models = wrapModelsWithCacheRetention(
		options.models ?? createModelRuntime(config.modelGateway),
		"short",
	);
	const remoteUrlForRepo =
		options.remoteUrlForRepo ?? ((repo: string) => `https://github.com/${repo}.git`);
	// A transport that cannot run a brief is no coding host either, so one value
	// decides the task name, the notice path, and what the task is wired with.
	const runner = options.runner?.runBrief ? options.runner : undefined;
	const codingHost = runner !== undefined;
	const taskName = codingHost ? JOB_TASK_NAME : ORCHESTRATION_TASK_NAME;
	const onReport =
		options.onReport ??
		((report: Report) => {
			logger.error("Pi-durable report", {
				kind: report.kind,
				error: report.error,
			});
		});
	const harness = await Harness.open(
		options.storage,
		{
			models,
			registry,
			settings: harnessSettings({
				toolExecution: "sequential",
				streamTimeoutMs: boundedStreamTimeoutMs(config.jobTimeoutMs),
			}),
			...(options.now ? { now: options.now } : {}),
			...(options.onWake ? { onWake: options.onWake } : {}),
			onReport,
		},
		BACKGROUND_CONTEXT,
	);
	const root = await harness.root(BACKGROUND_CONTEXT);
	const configLoader = options.configLoader ?? new RepoConfigLoader(30, logger);
	const task = createJobTask({
		config,
		logger,
		clients: options.clients,
		configLoader,
		models,
		harness,
		taskName,
		listJobs: (repo, limit) => listJobsForRepo(harness, taskName, repo, limit),
		cancelRepoJobs: (repo, except) =>
			cancelJobsForRepo(harness, taskName, repo, except),
		...(runner
			? {
					briefRunnerFactory: createRemoteBriefRunner,
					runnerTransport: runner,
					remoteUrlForRepo,
				}
			: {}),
		...(options.decisionFetch ? { decisionFetch: options.decisionFetch } : {}),
	});
	registry.install({ name: taskName, tasks: [task] });
	harness.resume();

	const deps = {
		harness,
		rootId: root.id,
		appSlug: config.appSlug,
		logger,
		task,
		allowedActors: config.allowedActors,
		servedRepos: config.servedRepos,
		...(codingHost ? {} : { filterAdmission: constrainAdmissionWithoutCodingHost }),
	};
	return {
		config,
		harness,
		admit: (input) => admitWebhook(deps, input),
		dispatch: (input) => dispatchCommand({ app: options.clients.app, input, deps }),
		listJobs: (repo, limit) => listJobsForRepo(harness, taskName, repo, limit),
		getJobByCommandKey: (key) => findJobByCommandKey(harness, taskName, key),
		getJob: (id, repo) => getJobDetail(harness, taskName, id, repo),
		activeJobs: () => countActiveJobs(harness, taskName),
		nextAlarm: async (now = Date.now()) => {
			const inspection = await harness.inspect(BACKGROUND_CONTEXT);
			return nextAlarmForTasks(
				inspection.tasks,
				now,
				options.recoveryMs ?? 60_000,
			);
		},
		wake: () => harness.wake(),
		resume: () => harness.resume(),
		closed: harness.closed,
		shutdown: () => harness.close(BACKGROUND_CONTEXT),
	};
}

/**
 * Control and an unresolved mention need no coding host: a model call is just
 * HTTPS, which this host can do. Only `work` and `review` need one, and an
 * intent that resolves to those answers with a notice instead.
 */
function constrainAdmissionWithoutCodingHost(
	admission: AdmissionPlan,
): AdmissionDecision {
	if (admission.request.kind === "control") return admission;
	if (admission.request.kind === "intent") return admission;
	if (admission.request.kind === "review" && admission.request.auto) {
		return { kind: "ignore", reason: "coding jobs are not supported on this host" };
	}
	return admissionNotice(admission, CODING_NEEDS_HOST_MESSAGE);
}
