import type { RunnerCall } from "./outbound-runner.ts";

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

export interface IlinkCrashHooks {
	afterChunkSentBeforeCommit?: (info: {
		taskId: number;
		chunkIndex: number;
		clientId: string;
	}) => void | Promise<void>;
}

export interface RunnerCrashHooks {
	afterClaimBeforeReturn?: (call: RunnerCall) => void | Promise<void>;
}
