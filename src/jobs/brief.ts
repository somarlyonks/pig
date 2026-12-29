import type { GitHubClient } from "../github/app.ts";
import type { Context } from "@earendil-works/chord/context";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Extension, Harness, TaskId } from "@earendil-works/pi-durable";

import type { DiffIndex } from "../diff.ts";
import type { RepositoryInfo } from "../github/repo.ts";
import type { Logger } from "../logger.ts";
import { repoDigest } from "../repositories.ts";

import type { JobWorkspace } from "../durable/workspace.ts";
import { PermanentJobError, TransientJobError } from "./errors.ts";
import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import type {
	BriefModelSpec,
	ReviewBriefChangedFile,
	ReviewBriefRequest,
	ReviewBriefResult,
	RunnerBriefRequest,
	RunnerBriefResult,
	WorkBriefRequest,
	WorkBriefResult,
} from "../durable/runner-brief.ts";
import type { AgentRunOptions, AgentRunResult } from "./context.ts";

/**
 * The result of host-side review setup that has to happen before the review
 * prompt is built, because it decides both the prompt's diff note and whether
 * a review can run at all.
 */
export type ReviewPreparation =
	| {
			status: "ready";
			diffTruncated: boolean;
			changedFiles?: ReviewBriefChangedFile[];
			diffIndex?: DiffIndex;
	  }
	| { status: "diff_too_large" };

/** Everything a review needs before its prompt exists. */
export type ReviewPreparationInput = Pick<
	ReviewBriefRequest,
	| "prNumber"
	| "baseRef"
	| "baseSha"
	| "headRef"
	| "headSha"
	| "title"
	| "body"
	| "author"
	| "focus"
	| "inlineContext"
> & {
	changedFiles?: ReviewBriefChangedFile[];
	maxFiles?: number;
};

/**
 * What a Durable Object needs from the coding runner: one brief, and its
 * cancellation. The runner reaches the Worker; the Worker never dials it.
 */
export interface RunnerBriefTransport {
	runBrief(brief: RunnerBriefRequest, signal?: AbortSignal): Promise<RunnerBriefResult>;
	cancelBrief(briefId: string): Promise<unknown>;
}

/**
 * One coding attempt, wherever it executes. Handlers build the brief and the
 * prompt; the host decides whether the agent loop runs in this process (Node)
 * or in a remote runner, and returns a normalized result either way.
 */
export interface BriefRunner {
	readonly remoteUrl: string;
	readonly model: BriefModelSpec;
	readonly reviewInstructions: string;
	readonly workInstructions: string;
	/** How the review agent reads the diff: a checkout file, or a local `git_diff` tool. */
	readonly reviewDiff: "checkout-file" | "git-diff-tool";
	prepareReview?(input: ReviewPreparationInput): Promise<ReviewPreparation>;
	runReviewBrief(brief: ReviewBriefRequest, signal: AbortSignal): Promise<ReviewBriefResult>;
	runWorkBrief(brief: WorkBriefRequest, signal: AbortSignal): Promise<WorkBriefResult>;
	cancelBrief(briefId: string): Promise<void>;
	/** Present only when the brief travels to another host that has to clone. */
	getGitToken?(): Promise<string>;
	recordCacheMetrics?(metrics: PromptCacheMetrics): Promise<void>;
}

/**
 * The runner's key for one attempt's brief. The Durable Object dispatches, caches
 * results, and cancels by this id, so it is built here and nowhere else: a
 * cancellation must name exactly the brief a dispatch created.
 *
 * A runner serves several repositories and keys its in-flight map, its cached
 * outcome documents, and its checkouts by this id alone, while a task id only
 * counts up inside one repository's Durable Object. The repository therefore has
 * to be part of the key.
 *
 * `repo` is the string admission stored (`input.repo` / `job.repo`), which is
 * already canonical; it still goes through `repoDigest`, so a caller that spells a
 * repository differently cannot address a second cache entry or checkout.
 */
export function briefIdFor(repo: string, jobId: string, attempt: number): string {
	return `${repoDigest(repo)}-${jobId}:a${attempt}`;
}

/** Everything a host needs to build a `BriefRunner` for one job attempt. */
export interface BriefRunnerOptions {
	logger: Logger;
	harness: Harness;
	octokit: GitHubClient;
	repoInfo: RepositoryInfo;
	jobId: string;
	taskId: TaskId;
	attempt: number;
	model: Model<Api>;
	thinking: ModelThinkingLevel | null;
	/** Per-kind agent instructions, so every host shares one definition. */
	instructions: { work: string; review: string };
	/** Coding tools; required only by a host that runs briefs in-process. */
	toolExtensions?: { work: Extension; review: Extension };
	/** The job checkout; required only by a host that runs briefs in-process. */
	workspace: JobWorkspace | null;
	context: Context;
	remoteUrl: string;
	getGitToken(): Promise<string>;
	addEvent(level: string, message: string): Promise<void>;
	recordCacheMetrics(metrics: PromptCacheMetrics): Promise<void>;
	/**
	 * The agent loop to run for a brief. Defaults to one durable conversation in
	 * this process; tests and embedders can substitute it.
	 */
	runAgent?(options: AgentRunOptions): Promise<AgentRunResult>;
	/** Present only on hosts that execute briefs elsewhere. */
	transport?: RunnerBriefTransport;
}

export type BriefRunnerFactory = (options: BriefRunnerOptions) => BriefRunner;

/**
 * Turns a brief's normalized status into the error a handler must throw. A
 * cancelled brief is an abort, a retryable failure is transient, and anything
 * else is permanent — one rule for every kind of brief.
 */
export function assertBriefCompleted(
	result: { status: "done" | "failed" | "timeout" | "aborted"; error: string | null; retryable: boolean },
	fallback: string,
): void {
	if (result.status === "aborted") {
		throw new Error(result.error ?? "The brief was cancelled.");
	}
	if (result.status === "done") return;
	const message = result.error ?? fallback;
	if (result.retryable) {
		throw new TransientJobError(message);
	}
	throw new PermanentJobError(message);
}
