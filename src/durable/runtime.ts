import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	Harness,
	createRegistry,
	type Extension,
	type HarnessOptions,
	type Report,
	type Storage,
	type Wake,
} from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import type { AppConfig } from "../config.ts";
import type { GitHubClients } from "../github/app.ts";
import { RepoConfigLoader } from "../github/repo-config.ts";
import type { BriefRunnerFactory, RunnerBriefTransport } from "../jobs/brief.ts";
import type { Logger } from "../logger.ts";
import type { AdmissionPlan } from "../webhooks/plan.ts";
import { dispatchCommand } from "../dispatch/admit.ts";
import {
	admissionNotice,
	admitWebhook,
	type AdmissionDecision,
	type AdmissionDeps,
} from "./admission.ts";
import { boundedStreamTimeoutMs, harnessSettings } from "./harness-policy.ts";
import {
	countActiveJobs,
	cancelJobsForRepo,
	findJobByCommandKey,
	getJobDetail,
	listJobsForRepo,
} from "./inspect.ts";
import {
	createJobTask,
	type JobTaskCheckpoint,
	type JobTaskResult,
} from "./job-task.ts";
import { createModelRuntime } from "./models.ts";
import { wrapModelsWithCacheRetention } from "./prompt-cache.ts";
import { createRemoteBriefRunner } from "./remote-brief.ts";
import type { PigApp } from "./runtime-types.ts";
import {
	CODING_NEEDS_HOST_MESSAGE,
	JOB_TASK_NAME,
	ORCHESTRATION_TASK_NAME,
} from "./task-types.ts";
import type { WorkspaceFactory } from "./workspace.ts";

/**
 * Where this host runs a coding brief: in this process, on a remote runner, or
 * nowhere. Everything else — admission, the job task, per-repository chains,
 * checkpoints, retries, and GitHub publishing — is the same app on every host,
 * so the task name and the notice path follow from this one value.
 */
export type CodingHost =
	| { kind: "none" }
	| {
			kind: "local";
			workspaceFactory: WorkspaceFactory;
			toolExtensions: { work: Extension; review: Extension };
			briefRunnerFactory: BriefRunnerFactory;
			env: NonNullable<HarnessOptions["env"]>;
	  }
	| {
			kind: "remote";
			transport: RunnerBriefTransport;
			remoteUrlForRepo?: (repo: string) => string;
	  };

export interface PigRuntimeOptions {
	config: AppConfig;
	logger: Logger;
	clients: GitHubClients;
	storage: Storage;
	codingHost: CodingHost;
	/** Injected models (tests); defaults to the configured model gateway. */
	models?: Models;
	configLoader?: RepoConfigLoader;
	decisionFetch?: typeof globalThis.fetch;
	now?: () => number;
	onWake?: (wake: Wake) => void;
	onReport?: (report: Report) => void;
}

/**
 * The one place a PiG app is assembled. A host supplies its storage and how a
 * coding brief executes; it gets back the same admittable, listable, cancellable
 * app either way.
 */
export async function createPigRuntime(
	options: PigRuntimeOptions,
): Promise<PigApp> {
	const { config, logger, codingHost } = options;
	const taskName =
		codingHost.kind === "none" ? ORCHESTRATION_TASK_NAME : JOB_TASK_NAME;
	const models = wrapModelsWithCacheRetention(
		options.models ?? createModelRuntime(config.modelGateway),
		"short",
	);
	const registry = createRegistry();
	if (codingHost.kind === "local") {
		registry.install(codingHost.toolExtensions.work);
		registry.install(codingHost.toolExtensions.review);
	}
	const onReport =
		options.onReport ??
		((report: Report) => {
			logger.error("Pi-durable report", {
				kind: report.kind,
				reason: "reason" in report ? report.reason : undefined,
				task: "task" in report ? report.task?.id : undefined,
				extension: "extension" in report ? report.extension : undefined,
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
			...(codingHost.kind === "local" ? { env: codingHost.env } : {}),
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
		...(codingHost.kind === "local"
			? {
					workspaceFactory: codingHost.workspaceFactory,
					toolExtensions: codingHost.toolExtensions,
					briefRunnerFactory: codingHost.briefRunnerFactory,
				}
			: {}),
		...(codingHost.kind === "remote"
			? {
					briefRunnerFactory: createRemoteBriefRunner,
					runnerTransport: codingHost.transport,
					...(codingHost.remoteUrlForRepo
						? { remoteUrlForRepo: codingHost.remoteUrlForRepo }
						: {}),
				}
			: {}),
		...(options.decisionFetch ? { decisionFetch: options.decisionFetch } : {}),
	});
	registry.install({ name: taskName, tasks: [task] });
	harness.resume();

	const deps: AdmissionDeps<JobTaskCheckpoint, JobTaskResult> = {
		harness,
		rootId: root.id,
		appSlug: config.appSlug,
		logger,
		task,
		allowedActors: config.allowedActors,
		servedRepos: config.servedRepos,
		...(codingHost.kind === "none"
			? { filterAdmission: constrainAdmissionWithoutCodingHost }
			: {}),
	};

	return {
		config,
		harness,
		admit: (input) => admitWebhook(deps, input),
		dispatch: (input) =>
			dispatchCommand({ app: options.clients.app, input, deps }),
		listJobs: (repo, limit) => listJobsForRepo(harness, taskName, repo, limit),
		getJobByCommandKey: (key) => findJobByCommandKey(harness, taskName, key),
		getJob: (id, repo) => getJobDetail(harness, taskName, id, repo),
		activeJobs: () => countActiveJobs(harness, taskName),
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
