import type { Octokit } from "@octokit/rest";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { ReviewResult } from "../agent/contract.ts";
import type {
	ReviewSplitPlan,
	ReviewSplitPlanInput,
	ReviewSynthesisInput,
} from "../agent/review-split.ts";
import type { JobWorkspace } from "../durable/workspace.ts";
import type { JobCrashHooks } from "../durable/crash-hooks.ts";
import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import type {
	BriefModelSpec,
	ReviewBriefRequest,
	ReviewBriefResult,
	WorkBriefRequest,
	WorkBriefResult,
} from "../durable/runner-brief.ts";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { RepositoryInfo } from "../github/repo.ts";
import type { Logger } from "../logger.ts";
import type { RepoConfig } from "../repo-config.ts";
import type { JobKind, JobOrigin, JobRequest } from "./types.ts";

export interface JobInfo {
	id: string;
	installationId: number;
	repo: string;
	kind: JobKind;
	attempts: number;
	maxAttempts: number;
	createdAt: number;
}

export type AgentToolSet = "work" | "review";

export interface AgentRunOptions {
	cwd: string;
	prompt: string;
	tools: AgentToolSet;
	timeoutMs: number;
	/** Overrides the default turn budget for this tool set. */
	maxTurns?: number;
	signal: AbortSignal;
	onLog?: (message: string) => void;
}

export type AgentRunStatus = "done" | "failed" | "timeout" | "aborted";

export interface AgentRunResult {
	status: AgentRunStatus;
	finalText: string;
	error: string | null;
	retryable: boolean;
	/** Why the run ended when it did not finish, e.g. `turn_limit`. */
	reason?: string;
	cacheMetrics?: PromptCacheMetrics;
}

export interface AgentSettings {
	model: ModelRef | null;
	thinking: ModelThinkingLevel | null;
	timeoutMs: number;
}

export type JobSummaryStatus =
	| "queued"
	| "running"
	| "waiting"
	| "sleeping"
	| "succeeded"
	| "failed"
	| "cancelled";

export interface JobSummary {
	id: string;
	kind: JobKind;
	origin: JobOrigin;
	status: JobSummaryStatus;
	attempts: number;
	maxAttempts: number;
	createdAt: number;
	summary: string;
	error: string | null;
}

export interface JobDetail {
	job: JobSummary;
	repo: string;
	request: JobRequest;
	events: string[];
	progressCommentId: number | null;
	reply: string | null;
	/** The handler's structured result, available once the job completed. */
	result: Record<string, unknown>;
	cacheMetrics?: PromptCacheMetrics | null;
}

export interface OrchestrationContext {
	job: JobInfo;
	request: JobRequest;
	repoInfo: RepositoryInfo;
	config: RepoConfig;
	octokit: Octokit;
	appSlug: string;
	appId: number;
	logger: Logger;
	signal: AbortSignal;
	checkpoint: unknown;
	setCheckpoint(value: unknown): Promise<void>;
	updateProgress(text: string): Promise<void>;
	setProgressAnchor(issueNumber: number): void;
	cancelRepositoryJobs(): Promise<{ cancelled: number; running: number }>;
	listJobs(limit: number): Promise<JobSummary[]>;
	addEvent(level: string, message: string): Promise<void>;
	now(): number;
}

export interface RunnerBriefExecutor {
	runReviewBrief(brief: ReviewBriefRequest, signal: AbortSignal): Promise<ReviewBriefResult>;
	runWorkBrief(brief: WorkBriefRequest, signal: AbortSignal): Promise<WorkBriefResult>;
	cancelBrief(briefId: string): Promise<void>;
	getGitToken(): Promise<string>;
	remoteUrl: string;
	model: BriefModelSpec;
	reviewInstructions: string;
	workInstructions: string;
	planReviewSplit?: (input: ReviewSplitPlanInput) => Promise<ReviewSplitPlan>;
	synthesizeReview?: (input: ReviewSynthesisInput) => Promise<ReviewResult>;
	recordCacheMetrics?: (metrics: PromptCacheMetrics) => Promise<void>;
}

export interface CodingJobContext extends OrchestrationContext {
	workspace: JobWorkspace;
	settings: AgentSettings;
	agent: (options: AgentRunOptions) => Promise<AgentRunResult>;
	runnerBrief?: RunnerBriefExecutor;
	crashHooks?: JobCrashHooks;
}

export interface JobOutcome {
	comment: string | null;
	summary: string;
	result: Record<string, unknown>;
}

export function skippedOutcome(summary: string): JobOutcome {
	return { comment: null, summary, result: { skipped: true, reason: summary } };
}
