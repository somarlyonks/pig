import type { Octokit } from "@octokit/rest";
import type { Context } from "@earendil-works/chord/context";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Extension, Harness, TaskId } from "@earendil-works/pi-durable";
import type { ReviewResult } from "../agent/contract.ts";
import type {
	ReviewSplitPlan,
	ReviewSplitPlanInput,
	ReviewSynthesisInput,
} from "../agent/review-split.ts";

import type { RepositoryInfo } from "../github/repo.ts";
import type { Logger } from "../logger.ts";

import type { JobWorkspace } from "../durable/workspace.ts";
import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import type {
	BriefModelSpec,
	ReviewBriefChangedFile,
	ReviewBriefRequest,
	ReviewBriefResult,
	WorkBriefRequest,
	WorkBriefResult,
} from "../durable/runner-brief.ts";
import type { RunnerBriefTransport } from "../durable/remote-runner.ts";
import type { AgentRunOptions, AgentRunResult } from "./context.ts";

/**
 * The result of host-side review setup that has to happen before the review
 * prompt is built, because it decides both the prompt's diff note and whether
 * a review can run at all.
 */
export type ReviewPreparation =
	| { status: "ready"; diffTruncated: boolean }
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
	| "changedFiles"
>;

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
	planReviewSplit?(input: ReviewSplitPlanInput): Promise<ReviewSplitPlan>;
	synthesizeReview?(input: ReviewSynthesisInput): Promise<ReviewResult>;
	recordCacheMetrics?(metrics: PromptCacheMetrics): Promise<void>;
}

/** Hex of the repository name, so two repositories can never sanitize to one key. */
function repoKey(repo: string): string {
	return Array.from(new TextEncoder().encode(repo), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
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
 * `repo` is the string admission stored (`input.repo` / `job.repo`), never
 * GitHub's `full_name`: the cancellation path only knows the former, and a
 * casing difference would cancel a brief the runner never saw.
 */
export function briefIdFor(repo: string, jobId: string, attempt: number): string {
	return `${repoKey(repo)}-${jobId}:a${attempt}`;
}

/** Everything a host needs to build a `BriefRunner` for one job attempt. */
export interface BriefRunnerOptions {
	logger: Logger;
	harness: Harness;
	octokit: Octokit;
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
	/** Split planning runs on the Durable Object side, never in an execution host. */
	planReviewSplit?(input: ReviewSplitPlanInput): Promise<ReviewSplitPlan>;
	synthesizeReview?(input: ReviewSynthesisInput): Promise<ReviewResult>;
	/**
	 * The agent loop to run for a brief. Defaults to one durable conversation in
	 * this process; tests and embedders can substitute it.
	 */
	runAgent?(options: AgentRunOptions): Promise<AgentRunResult>;
	/** Present only on hosts that execute briefs elsewhere. */
	transport?: RunnerBriefTransport;
}

export type BriefRunnerFactory = (options: BriefRunnerOptions) => BriefRunner;
