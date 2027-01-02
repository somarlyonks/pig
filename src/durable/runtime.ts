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
import { RepoMetadataLoader } from "../github/repo.ts";
import { RepoConfigLoader } from "../github/repo-config.ts";
import type { Logger } from "../logger.ts";
import type { AdmissionPlan } from "../jobs/admission.ts";
import { dispatchCommand } from "../dispatch/admit.ts";
import {
	admissionNotice,
	admitPlannedWebhook,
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
import { wrapModelsWithCacheRetention } from "./prompt-cache.ts";
import type { PigApp } from "./runtime-types.ts";
import { jobTaskNameFor, type CodingHost } from "./coding-host.ts";
import { CODING_NEEDS_HOST_MESSAGE } from "./task-types.ts";

export interface PigRuntimeOptions {
	config: AppConfig;
	logger: Logger;
	clients: GitHubClients;
	storage: Storage;
	codingHost: CodingHost;
	/** Model registry supplied by the host runtime (Node full catalog or Cloudflare lean registry). */
	models: Models;
	configLoader?: RepoConfigLoader;
	repoMetadataLoader?: RepoMetadataLoader;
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
	const taskName = jobTaskNameFor(codingHost);
	const models = wrapModelsWithCacheRetention(options.models, "short");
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
	const repoMetadataLoader =
		options.repoMetadataLoader ??
		new RepoMetadataLoader(options.now ? { now: options.now } : {});
	const task = createJobTask({
		config,
		logger,
		clients: options.clients,
		configLoader,
		repoMetadataLoader,
		models,
		harness,
		coding: codingHost,
		cancelRepoJobs: (repo, except, scope) =>
			cancelJobsForRepo(harness, taskName, repo, except, scope),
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
		schedulePolicy: config,
		...(options.clients.rememberInstallationId
			? {
					onInstallationResolved: (repo: string, installationId: number) =>
						options.clients.rememberInstallationId?.(repo, installationId),
				}
			: {}),
		...(codingHost.kind === "none"
			? { filterAdmission: constrainAdmissionWithoutCodingHost }
			: {}),
	};

	return {
		config,
		harness,
		admit: (input) => admitWebhook(deps, input),
		admitPlanned: (input) => admitPlannedWebhook(deps, input),
		dispatch: (input) =>
			dispatchCommand({
				app: options.clients.app,
				input,
				deps,
				...(options.clients.resolveInstallationId
					? {
							resolveInstallationId: (repo: string) =>
								options.clients.resolveInstallationId!(repo),
						}
					: {}),
			}),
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
