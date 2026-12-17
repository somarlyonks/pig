import type { RunnerBriefRequest, RunnerBriefResult } from "./runner-brief.ts";

/**
 * What a Durable Object needs from the coding runner: one brief, and its
 * cancellation. The runner reaches the Worker; the Worker never dials it.
 */
export interface RunnerBriefTransport {
	runBrief(brief: RunnerBriefRequest, signal?: AbortSignal): Promise<RunnerBriefResult>;
	cancelBrief(briefId: string): Promise<unknown>;
}
