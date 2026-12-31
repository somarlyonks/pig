import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import type { JobKind, JobOrigin, JobRequest } from "./types.ts";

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
