import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	Harness,
	createRegistry,
	type Report,
	type SessionEnd,
	type Storage,
	type Wake,
} from "@earendil-works/pi-durable";
import type { AppConfig } from "../config.ts";
import type { Models } from "@earendil-works/pi-ai/models";
import type { AdmissionPlan } from "../webhooks/plan.ts";
import type { GitHubClients } from "../github/app.ts";
import { RepoConfigLoader } from "../github/repo-config.ts";
import type { JobDetail, JobSummary } from "../jobs/context.ts";
import type { Logger } from "../logger.ts";
import { dispatchCommand } from "../dispatch/admit.ts";
import {
	admissionNotice,
	admitWebhook,
	type AdmissionDecision,
	type WebhookInput,
	type WebhookResult,
} from "./admission.ts";
import { nextAlarmForTasks } from "./alarm.ts";
import {
	countActiveJobs,
	cancelJobsForRepo,
	findJobByCommandKey,
	getJobDetail,
	listJobsForRepo,
} from "./inspect.ts";
import { createModelRuntime } from "./models.ts";
import { wrapModelsWithCacheRetention } from "./prompt-cache.ts";
import { CODING_NEEDS_HOST_MESSAGE, createOrchestrationTask } from "./orchestration-task.ts";
import { ORCHESTRATION_TASK_NAME } from "./task-types.ts";
import type { DispatchPlanInput } from "../dispatch/plan.ts";



export interface OrchestrationRuntimeOptions {
	storage: Storage;
	config: AppConfig;
	clients: GitHubClients;
	logger: Logger;
	configLoader?: RepoConfigLoader;
	models?: Models;
	decisionFetch?: typeof globalThis.fetch;
	now?: () => number;
	onWake?: (wake: Wake) => void;
	onReport?: (report: Report) => void;
	recoveryMs?: number;
}

export type DurableRuntime = OrchestrationRuntime;

export interface OrchestrationRuntime {
	config: AppConfig;
	harness: Harness;
	admit(input: WebhookInput): Promise<WebhookResult>;
	dispatch(input: DispatchPlanInput): Promise<WebhookResult>;
	listJobs(repo: string, limit: number): Promise<JobSummary[]>;
	getJob(id: string, repo?: string): Promise<JobDetail | null>;
	getJobByCommandKey(idempotencyKey: string): Promise<JobDetail | null>;
	activeJobs(): Promise<number>;
	nextAlarm(now?: number): Promise<number | undefined>;
	wake(): Wake;
	resume(): void;
	closed: Promise<SessionEnd>;
	shutdown(): Promise<void>;
}

export async function createOrchestrationRuntime(
	options: OrchestrationRuntimeOptions,
): Promise<OrchestrationRuntime> {
	const { config, logger } = options;
	const registry = createRegistry();
	const models = wrapModelsWithCacheRetention(
		options.models ?? createModelRuntime(config.modelGateway),
		"short",
	);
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
			settings: { extensions: [] },
			...(options.now ? { now: options.now } : {}),
			...(options.onWake ? { onWake: options.onWake } : {}),
			onReport,
		},
		BACKGROUND_CONTEXT,
	);
	const root = await harness.root(BACKGROUND_CONTEXT);
	const configLoader = options.configLoader ?? new RepoConfigLoader(30, logger);
	const task = createOrchestrationTask({
		config,
		logger,
		clients: options.clients,
		configLoader,
		models,
		harness,
		listJobs: (repo, limit) =>
			listJobsForRepo(harness, ORCHESTRATION_TASK_NAME, repo, limit),
		cancelRepoJobs: (repo, except) =>
			cancelJobsForRepo(harness, ORCHESTRATION_TASK_NAME, repo, except),
		...(options.decisionFetch ? { decisionFetch: options.decisionFetch } : {}),
	});
	registry.install({ name: "pig.orchestration", tasks: [task] });
	harness.resume();

	const constrainAdmission = (admission: AdmissionPlan): AdmissionDecision => {
		// Control and an unresolved mention need no coding host: a model call is
		// just HTTPS, which this host can do. Only work and review need one, and
		// an intent that resolves to those answers with a notice instead.
		if (admission.request.kind === "control") return admission;
		if (admission.request.kind === "intent") return admission;
		if (admission.request.kind === "review" && admission.request.auto) {
			return { kind: "ignore", reason: "coding jobs are not supported on this host" };
		}
		return admissionNotice(admission, CODING_NEEDS_HOST_MESSAGE);
	};
	const deps = {
		harness,
		rootId: root.id,
		appSlug: config.appSlug,
		logger,
		task,
		filterAdmission: constrainAdmission,
		allowedActors: config.allowedActors,
		servedRepos: config.servedRepos,
	};
	const runtime: OrchestrationRuntime = {
		config,
		harness,
		admit: (input) => admitWebhook(deps, input),
		dispatch: (input) => dispatchCommand({ app: options.clients.app, input, deps }),
		listJobs: (repo, limit) =>
			listJobsForRepo(harness, ORCHESTRATION_TASK_NAME, repo, limit),
		getJobByCommandKey: (key) =>
			findJobByCommandKey(harness, ORCHESTRATION_TASK_NAME, key),
		getJob: async (id, repo) => {
			const detail = await getJobDetail(harness, ORCHESTRATION_TASK_NAME, id);
			if (!detail) return null;
			if (repo !== undefined && detail.repo !== repo) return null;
			return detail;
		},
		activeJobs: () => countActiveJobs(harness, ORCHESTRATION_TASK_NAME),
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
	return runtime;
}
