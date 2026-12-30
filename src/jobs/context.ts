import type { GitHubClient } from "../github/app.ts";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { JobCrashHooks } from "../durable/crash-hooks.ts";
import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import type { BriefRunner } from "./brief.ts";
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
	octokit: GitHubClient;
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

export interface CodingJobContext extends OrchestrationContext {
	settings: AgentSettings;
	/** The single coding execution path; handlers never touch the workspace or Git directly. */
	brief: BriefRunner;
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
