import type { GitHubClient } from "../github/app.ts";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { BriefRunner } from "./brief.ts";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { RepositoryInfo } from "../github/repo.ts";
import type { Logger } from "../logger.ts";
import type { RepoConfig } from "../repo-config.ts";
import type { JobKind, JobRequest } from "./types.ts";

/**
 * Optional deterministic crash-injection hooks placed immediately between an
 * irreversible external side effect and its durable checkpoint commit.
 * Production runtimes leave these unset; recovery tests inject failures to
 * prove idempotent resume without duplicate external effects.
 */
export interface JobCrashHooks {
	afterPushBeforeCheckpoint?: (info: {
		branch: string;
		commitSha: string;
	}) => void | Promise<void>;
	afterReviewBeforeCheckpoint?: (info: {
		reviewUrl: string;
		headSha: string;
	}) => void | Promise<void>;
}

export interface JobInfo {
	id: string;
	installationId: number;
	repo: string;
	kind: JobKind;
	attempts: number;
	maxAttempts: number;
	createdAt: number;
}

export interface AgentSettings {
	model: ModelRef | null;
	thinking: ModelThinkingLevel | null;
	timeoutMs: number;
}

export type CancelScope =
	| { type: "issue" | "pull_request"; number: number }
	| { type: "repository" };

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
	setProgressAnchor(issueNumber: number): void;
	cancelRepositoryJobs(scope?: CancelScope): Promise<{ cancelled: number; running: number }>;
	addEvent(level: string, message: string): Promise<void>;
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
