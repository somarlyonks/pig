import type { Extension, HarnessOptions } from "@earendil-works/pi-durable";
import type { LocalBriefRunnerFactory } from "./local-brief.ts";
import type { RunnerBriefTransport } from "./outbound-runner.ts";
import { JOB_TASK_NAME, ORCHESTRATION_TASK_NAME } from "./task-types.ts";
import type { WorkspaceFactory } from "./workspace.ts";

/**
 * Where this host runs a coding brief: in this process, on a remote runner, or
 * nowhere. Everything else — admission, the job task, per-repository chains,
 * checkpoints, retries, and GitHub publishing — is the same app on every host,
 * so the task name, the installed tools, and the notice path follow from this
 * one value instead of from a set of independent flags that could disagree.
 */
export type CodingHost =
	| { kind: "none" }
	| {
			kind: "local";
			workspaceFactory: WorkspaceFactory;
			toolExtensions: { work: Extension; review: Extension };
			briefRunnerFactory: LocalBriefRunnerFactory;
			env: NonNullable<HarnessOptions["env"]>;
	  }
	| {
			kind: "remote";
			transport: RunnerBriefTransport;
			remoteUrlForRepo?: (repo: string) => string;
	  };

/** A coding host runs `pig.job`; one that can only orchestrate runs its own task. */
export function jobTaskNameFor(coding: CodingHost): string {
	return coding.kind === "none" ? ORCHESTRATION_TASK_NAME : JOB_TASK_NAME;
}
