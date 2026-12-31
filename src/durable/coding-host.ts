import type { Context } from "@earendil-works/chord/context";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
	Extension,
	Harness,
	HarnessOptions,
	TaskId,
} from "@earendil-works/pi-durable";
import type { AppConfig } from "../config.ts";
import type { GitHubClient } from "../github/app.ts";
import type { RepositoryInfo } from "../github/repo.ts";
import { briefIdFor, type BriefRunner } from "../jobs/brief.ts";
import { PermanentJobError } from "../jobs/errors.ts";
import type { Logger } from "../logger.ts";
import type { LocalBriefRunnerFactory } from "./local-brief.ts";
import type { RunnerBriefTransport } from "./outbound-runner.ts";
import type { PromptCacheMetrics } from "./prompt-cache.ts";
import { createRemoteBriefRunner } from "./remote-brief.ts";
import { JOB_TASK_NAME, ORCHESTRATION_TASK_NAME } from "./task-types.ts";
import type {
	JobWorkspace,
	WorkspaceCreateOptions,
	WorkspaceFactory,
} from "./workspace.ts";

/**
 * Where this host runs a coding brief: in this process, on a remote runner, or
 * nowhere. Everything else — admission, the job task, per-repository chains,
 * checkpoints, retries, and GitHub publishing — is the same app on every host,
 * so the task name, the installed tools, and the notice path follow from this
 * one value instead of from a set of independent flags that could disagree.
 */
export type CodingHost =
	| { kind: "none" }
	| {
			kind: "local";
			workspaceFactory: WorkspaceFactory;
			toolExtensions: { work: Extension; review: Extension };
			briefRunnerFactory: LocalBriefRunnerFactory;
			env: NonNullable<HarnessOptions["env"]>;
	  }
	| {
			kind: "remote";
			transport: RunnerBriefTransport;
			remoteUrlForRepo?: (repo: string) => string;
	  };

export type AttemptSessionOptions = WorkspaceCreateOptions;

export interface CodingAttemptSession {
	readonly workspace?: JobWorkspace;
}

export interface CreateBriefRunnerOptions {
	config: AppConfig;
	logger: Logger;
	harness: Harness;
	octokit: GitHubClient;
	repoInfo: RepositoryInfo;
	repo: string;
	jobId: string;
	taskId: TaskId;
	attempt: number;
	model: Model<Api>;
	thinking: ModelThinkingLevel | null;
	instructions: (kind: "work" | "review", hasWebTools: boolean) => string;
	context: Context;
	session: CodingAttemptSession | null;
	getGitToken(): Promise<string>;
	addEvent(level: string, message: string): Promise<void>;
	recordCacheMetrics(metrics: PromptCacheMetrics): Promise<void>;
}

export interface AbortAttemptOptions extends AttemptSessionOptions {
	jobId: string;
	logger: Logger;
}

/**
 * Lifecycle boundary for executing, cleaning up, and aborting coding attempts
 * across `none`, `local`, and `remote` hosts.
 */
export interface CodingHostAdapter {
	canRunCoding(): boolean;
	openAttemptSession(options: AttemptSessionOptions): Promise<CodingAttemptSession | null>;
	createBriefRunner(options: CreateBriefRunnerOptions): BriefRunner;
	cleanupAttempt(session: CodingAttemptSession | null, logger: Logger): Promise<void>;
	abortAttempt(options: AbortAttemptOptions): Promise<void>;
}

/** A coding host runs `pig.job`; one that can only orchestrate runs its own task. */
export function jobTaskNameFor(coding: CodingHost): string {
	return coding.kind === "none" ? ORCHESTRATION_TASK_NAME : JOB_TASK_NAME;
}

export function createCodingHostAdapter(coding: CodingHost): CodingHostAdapter {
	switch (coding.kind) {
		case "none":
			return {
				canRunCoding: () => false,
				openAttemptSession: async () => null,
				createBriefRunner: () => {
					throw new PermanentJobError("No model is configured for this repository.");
				},
				cleanupAttempt: async () => {},
				abortAttempt: async () => {},
			};
		case "remote":
			return {
				canRunCoding: () => true,
				openAttemptSession: async () => null,
				createBriefRunner: (options) =>
					createRemoteBriefRunner({
						transport: coding.transport,
						model: options.model,
						thinking: options.thinking,
						instructions: {
							work: options.instructions("work", false),
							review: options.instructions("review", false),
						},
						remoteUrl:
							coding.remoteUrlForRepo?.(options.repo) ??
							`https://github.com/${options.repo}.git`,
						getGitToken: options.getGitToken,
						recordCacheMetrics: options.recordCacheMetrics,
					}),
				cleanupAttempt: async () => {},
				abortAttempt: async (options) => {
					// One attempt runs one brief, so one cancellation is the whole fan-out.
					const briefId = briefIdFor(options.input.repo, options.jobId, options.attempt);
					await Promise.allSettled([coding.transport.cancelBrief(briefId)]);
				},
			};
		case "local":
			return {
				canRunCoding: () => true,
				openAttemptSession: async (options) => ({
					workspace: await coding.workspaceFactory(options),
				}),
				createBriefRunner: (options) => {
					const workspace = options.session?.workspace;
					if (!workspace) {
						throw new PermanentJobError(
							"No workspace is available for this local coding job.",
						);
					}
					const hasWebTools = Boolean(
						options.config.deepseekApiKey || options.config.exaApiKey,
					);
					return coding.briefRunnerFactory({
						logger: options.logger,
						harness: options.harness,
						octokit: options.octokit,
						repoInfo: options.repoInfo,
						jobId: options.jobId,
						taskId: options.taskId,
						attempt: options.attempt,
						model: options.model,
						thinking: options.thinking,
						instructions: {
							work: options.instructions("work", hasWebTools),
							review: options.instructions("review", hasWebTools),
						},
						toolExtensions: coding.toolExtensions,
						workspace,
						context: options.context,
						remoteUrl: `https://github.com/${options.repo}.git`,
						addEvent: options.addEvent,
						recordCacheMetrics: options.recordCacheMetrics,
					});
				},
				cleanupAttempt: async (session, logger) => {
					const workspace = session?.workspace;
					if (!workspace) return;
					try {
						await workspace.cleanup();
					} catch (error) {
						logger.warn("Could not clean up the job workspace", { error });
					}
				},
				abortAttempt: async (options) => {
					try {
						const workspace = await coding.workspaceFactory(options);
						await workspace.cleanup();
					} catch (error) {
						options.logger.warn("Could not clean up the cancelled job workspace", {
							error,
						});
					}
				},
			};
	}
}
