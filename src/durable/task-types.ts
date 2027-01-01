import type { JsonValue } from "@earendil-works/chord/json";
import type { RunningTask, TaskRuntime } from "@earendil-works/pi-durable";
import type { JobRequest } from "../jobs/types.ts";

export const JOB_TASK_NAME = "pig.job";
/**
 * The task name a host without a coding execution host registers under. It stays
 * separate from `pig.job` so an existing orchestration-only deployment keeps
 * finding (and resuming) the tasks it already stored.
 */
export const ORCHESTRATION_TASK_NAME = "pig.orchestration";

/** What PiG answers when a request needs a coding host this instance has none of. */
export const CODING_NEEDS_HOST_MESSAGE =
	"PiG has no coding execution host here, so it cannot change code or review a pull request. Add PIG_RUNNER_TOKEN to this Worker and run the coding runner, or run the Node host.";

export interface JobTaskInput {
	installationId: number;
	repo: string;
	request: JobRequest;
	idempotencyKey: string;
	maxAttempts: number;
	previousTaskId: number | null;
	/** Set when a job attaches to multiple lanes (e.g. a PR-anchored work job sharing the PR's review lane). */
	previousTaskIds?: number[];
	createdAt: number;
}

export interface JobTaskCheckpoint {
	phase: "run";
	previousTaskId: number | null;
	previousTaskIds?: number[];
	attempt: number;
	/** Set once an unchained intent task has attached to its target lane(s). */
	chained?: boolean;
	/** Monotonic counter for unique PoolSlotSignal keys across sleep transitions. */
	poolWaitSeq?: number;
	/** Active PoolSlotSignal key while parked in a concurrency pool waiter queue. */
	poolWaitKey?: string;
}

export interface JobTaskResult {
	summary: string;
	result: Record<string, JsonValue>;
}

export type JobTask = RunningTask<JobTaskInput, JobTaskCheckpoint, JobTaskResult>;
export type JobRuntime = TaskRuntime<JobTaskInput, JobTaskCheckpoint, JobTaskResult, object>;
export type JobTx = Parameters<Parameters<JobRuntime["commit"]>[0]>[0];
export type JobTransition = Awaited<ReturnType<Parameters<JobRuntime["commit"]>[0]>>;
