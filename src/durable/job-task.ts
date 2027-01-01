import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	defineTask,
	type ConversationId,
	type Harness,
	type Task,
	type TaskId,
} from "@earendil-works/pi-durable";
import type { AppConfig } from "../config.ts";
import type { GitHubClients } from "../github/app.ts";
import { RepoMetadataLoader, splitRepository } from "../github/repo.ts";
import type { RepoConfigLoader } from "../github/repo-config.ts";
import type { CancelScope, JobCrashHooks, JobOutcome } from "../jobs/context.ts";
import { toJobError, truncateError } from "../jobs/errors.ts";
import type { JobRequest } from "../jobs/types.ts";
import type { Logger } from "../logger.ts";
import {
	createCodingHostAdapter,
	jobTaskNameFor,
	type CodingAttemptSession,
	type CodingHost,
	type CodingHostAdapter,
} from "./coding-host.ts";
import type { JobDocValue } from "./docs.ts";
import { backoffForAttempt, shouldReportFailure } from "./failure.ts";
import { jobKey, readJobDoc, resolvedJobKind } from "./job-docs.ts";
import {
	ackAndResolveSettings,
	authorizeRepository,
	createInstallationTokenLookup,
	runHandler,
	type InstallationTokenLookup,
	type PreparedJob,
} from "./job-preparation.ts";
import {
	commitJobUpdate,
	markJobRunning,
	mutateJobDoc,
	resolveIntentAndChain,
	waitForPredecessor,
	type JobRuntime,
	type JobTask,
} from "./job-scheduling.ts";
import { ProgressComment } from "./progress.ts";
import type { JobTaskCheckpoint, JobTaskInput, JobTaskResult } from "./task-types.ts";

export type { JobTaskInput, JobTaskCheckpoint, JobTaskResult };

export type JobTaskDefinition = Task<
	JobTaskInput,
	JobTaskCheckpoint,
	JobTaskResult,
	object
>;

export interface JobTaskDeps {
	config: AppConfig;
	logger: Logger;
	clients: GitHubClients;
	configLoader: RepoConfigLoader;
	repoMetadataLoader?: RepoMetadataLoader;
	models: Models;
	harness: Harness;
	cancelRepoJobs(
		repo: string,
		exceptTaskId: TaskId,
		scope?: CancelScope,
	): Promise<{ cancelled: number; running: number }>;
	/** Where this host runs coding briefs; also what names the task. */
	coding: CodingHost;
	decisionFetch?: typeof globalThis.fetch;
	crashHooks?: JobCrashHooks;
}

type ResolvedJobTaskDeps = JobTaskDeps & {
	repoMetadataLoader: RepoMetadataLoader;
};

function progressIssueNumber(request: JobRequest, checkpoint: JsonValue | null): number | null {
	if (request.origin === "console" && request.kind === "control" && request.action === "cancel") {
		return null;
	}
	const source = request.source;
	if (source.type === "issue" || source.type === "pull_request") return source.number;
	if (source.type === "generated") {
		const record = checkpoint as { anchorNumber?: unknown } | null;
		return typeof record?.anchorNumber === "number" ? record.anchorNumber : null;
	}
	return null;
}

function createProgress(
	deps: JobTaskDeps,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	jobDoc: JobDocValue,
): ProgressComment {
	const { owner, name } = splitRepository(task.input.repo);
	return new ProgressComment({
		octokit: deps.clients.installation(task.input.installationId),
		repoInfo: { owner, name },
		issueNumber: progressIssueNumber(task.input.request, jobDoc.checkpoint),
		initialId: jobDoc.progressCommentId,
		logger: deps.logger,
		onCreated: (id) =>
			mutateJobDoc(task.id, runtime, context, (doc) => {
				doc.progressCommentId = id;
			}),
	});
}

async function deliverOutcome(
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	progress: ProgressComment,
	text: string,
): Promise<void> {
	if (!(await progress.update(text))) {
		await mutateJobDoc(task.id, runtime, context, (doc) => {
			doc.reply = text.slice(0, 20_000);
		});
	}
}

async function handleFailure(
	deps: JobTaskDeps,
	host: CodingHostAdapter,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	error: unknown,
	progress: ProgressComment,
	session: CodingAttemptSession | null,
): Promise<void> {
	const state = task.state.checkpoint;
	const input = task.input;
	const jobError = toJobError(error);
	deps.logger.warn("Job attempt failed", {
		jobId: jobKey(task.id),
		repo: input.repo,
		attempt: state.attempt,
		error: jobError.message,
		retryable: jobError.retryable,
	});
	const message = truncateError(jobError.message, 2000);

	if (jobError.retryable && state.attempt < input.maxAttempts) {
		const nextAttempt = state.attempt + 1;
		const until = runtime.now() + backoffForAttempt(state.attempt);
		if (shouldReportFailure(input.request)) {
			await deliverOutcome(
				task,
				runtime,
				context,
				progress,
				`PiG hit a temporary problem and will retry (attempt ${nextAttempt}/${input.maxAttempts}).`,
			);
		}
		await commitJobUpdate(task, runtime, context, {
			doc: (doc) => {
				doc.status = "queued";
				doc.attempt = nextAttempt;
				doc.error = message;
			},
			index: { status: "sleeping", attempts: nextAttempt, error: message },
			policy: deps.config,
			transition: (current) => ({
				status: "sleeping",
				until,
				checkpoint: {
					phase: "run",
					previousTaskId: null,
					attempt: nextAttempt,
					...(current.state.checkpoint.chained ? { chained: true } : {}),
					...(current.state.checkpoint.poolWaitSeq !== undefined
						? { poolWaitSeq: current.state.checkpoint.poolWaitSeq }
						: {}),
				},
			}),
		});
		return;
	}

	const failureText = `PiG could not complete this request: ${message}`;
	if (shouldReportFailure(input.request)) {
		await deliverOutcome(task, runtime, context, progress, failureText);
	}
	await commitJobUpdate(task, runtime, context, {
		doc: (doc) => {
			doc.status = "failed";
			doc.error = message;
		},
		index: { status: "failed", error: message },
		policy: deps.config,
		transition: () => ({
			status: "terminal",
			outcome: { status: "failed", error: { message } },
		}),
	});
	await host.cleanupAttempt(session, deps.logger);
}

async function finalizeJobSuccess(
	deps: JobTaskDeps,
	host: CodingHostAdapter,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	progress: ProgressComment,
	outcome: JobOutcome,
	session: CodingAttemptSession | null,
): Promise<void> {
	if (outcome.comment !== null) {
		await deliverOutcome(task, runtime, context, progress, outcome.comment);
	}
	const result: JobTaskResult = {
		summary: outcome.summary,
		result: outcome.result as Record<string, JsonValue>,
	};
	await commitJobUpdate(task, runtime, context, {
		doc: (doc) => {
			doc.status = "succeeded";
			doc.summary = outcome.summary;
			doc.error = null;
		},
		index: { status: "succeeded", summary: outcome.summary, error: null },
		policy: deps.config,
		transition: () => ({
			status: "terminal",
			outcome: { status: "completed", result },
		}),
	});
	deps.logger.info("Job succeeded", {
		jobId: jobKey(task.id),
		repo: task.input.repo,
		summary: outcome.summary,
	});
	await host.cleanupAttempt(session, deps.logger);
}

async function openCodingSession(
	deps: JobTaskDeps,
	host: CodingHostAdapter,
	getGitToken: InstallationTokenLookup,
	task: JobTask,
	signal: AbortSignal,
	request: JobRequest,
): Promise<CodingAttemptSession | null> {
	if (request.kind !== "work" && request.kind !== "review") return null;
	return host.openAttemptSession({
		config: deps.config,
		input: task.input,
		taskId: task.id,
		attempt: task.state.checkpoint.attempt,
		signal,
		getGitToken: () => getGitToken(task.input.installationId),
	});
}

async function runPhase(
	deps: ResolvedJobTaskDeps,
	host: CodingHostAdapter,
	getGitToken: InstallationTokenLookup,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
): Promise<void> {
	if (await waitForPredecessor(task, runtime, context, deps.config)) return;
	if (!(await markJobRunning(deps, host, task, runtime, context))) return;

	const jobDoc = await readJobDoc(deps.harness, task.id, context);
	const progress = createProgress(deps, task, runtime, context, jobDoc);
	let session: CodingAttemptSession | null = null;
	try {
		const authorized = await authorizeRepository(deps, task);
		const { request, waited } = await resolveIntentAndChain(
			deps, host, task, runtime, context, authorized, jobDoc,
		);
		if (waited) return;

		const resolved = await ackAndResolveSettings(deps, host, authorized.repoConfig, request, progress);
		const prepared: PreparedJob = {
			...authorized,
			settings: resolved.settings,
			resolvedModel: resolved.model,
			jobDoc,
		};
		session = await openCodingSession(deps, host, getGitToken, task, runtime.signal, request);
		const outcome = await runHandler(
			deps, host, getGitToken, task, runtime, context, prepared, progress, session, request,
		);
		if (runtime.signal.aborted) return;
		await finalizeJobSuccess(deps, host, task, runtime, context, progress, outcome, session);
	} catch (error) {
		if (runtime.signal.aborted) return;
		try {
			await handleFailure(deps, host, task, runtime, context, error, progress, session);
		} catch (failureError) {
			deps.logger.error("Could not record the job failure", { error: failureError });
		}
	}
}

async function abortPhase(
	deps: JobTaskDeps,
	host: CodingHostAdapter,
	getGitToken: InstallationTokenLookup,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
): Promise<void> {
	const input = task.input;
	const jobDoc = await readJobDoc(deps.harness, task.id, context);
	if (jobDoc.conversationId !== null) {
		try {
			const conversation = await deps.harness.conversation(
				jobDoc.conversationId as ConversationId,
				context,
			);
			await conversation?.abort(BACKGROUND_CONTEXT);
		} catch (error) {
			deps.logger.debug("Could not abort the agent conversation during cancellation", {
				error,
			});
		}
	}
	const kind = resolvedJobKind(input, jobDoc.resolvedIntent);
	if (kind === "work" || kind === "review") {
		await host.abortAttempt({
			config: deps.config,
			input,
			taskId: task.id,
			jobId: jobKey(task.id),
			attempt: task.state.checkpoint.attempt,
			signal: runtime.signal,
			getGitToken: () => getGitToken(input.installationId),
			logger: deps.logger,
		});
	}
	try {
		const progress = createProgress(deps, task, runtime, context, jobDoc);
		if (shouldReportFailure(input.request)) {
			await progress.update("PiG cancelled this job.");
		}
	} catch (error) {
		deps.logger.warn("Could not post the cancellation comment", { error });
	}
	await commitJobUpdate(task, runtime, context, {
		doc: (doc) => {
			doc.status = "cancelled";
			doc.error = "Cancelled by request";
		},
		index: { status: "cancelled", error: "Cancelled by request" },
		policy: deps.config,
		transition: () => ({
			status: "terminal",
			outcome: { status: "aborted", reason: "cancelled" },
		}),
	});
	deps.logger.info("Job cancelled", { jobId: jobKey(task.id), repo: input.repo });
}

export function createJobTask(deps: JobTaskDeps): JobTaskDefinition {
	const resolvedDeps: ResolvedJobTaskDeps = {
		...deps,
		repoMetadataLoader: deps.repoMetadataLoader ?? new RepoMetadataLoader(),
	};
	const getGitToken = createInstallationTokenLookup(resolvedDeps.clients);
	const host = createCodingHostAdapter(resolvedDeps.coding);
	return defineTask<JobTaskInput, JobTaskCheckpoint, JobTaskResult>({
		name: jobTaskNameFor(resolvedDeps.coding),
		version: 1,
		initial: (input) => ({
			phase: "run",
			previousTaskId: input.previousTaskId,
			...(input.previousTaskIds ? { previousTaskIds: input.previousTaskIds } : {}),
			attempt: 1,
		}),
		phases: {
			run: (task, runtime, context) =>
				runPhase(resolvedDeps, host, getGitToken, task, runtime, context),
		},
		abort: (task, runtime, context) =>
			abortPhase(resolvedDeps, host, getGitToken, task, runtime, context),
	});
}
