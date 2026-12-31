import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { BriefRunner } from "../jobs/brief.ts";
import type { RunnerBriefTransport } from "./outbound-runner.ts";
import type { PromptCacheMetrics } from "./prompt-cache.ts";
import {
	serializeBriefModel,
	type ReviewBriefResult,
	type RunnerBriefRequest,
	type RunnerBriefResult,
	type WorkBriefResult,
} from "./runner-brief.ts";

/** Everything a remote-runner host needs to build a `BriefRunner` for one job attempt. */
export interface RemoteBriefRunnerOptions {
	transport: RunnerBriefTransport;
	model: Model<Api>;
	thinking: ModelThinkingLevel | null;
	/** Per-kind agent instructions, so every host shares one definition. */
	instructions: { work: string; review: string };
	remoteUrl: string;
	getGitToken(): Promise<string>;
	recordCacheMetrics?(metrics: PromptCacheMetrics): Promise<void>;
}

/**
 * A brief executed by the remote coding runner. The Durable Object stays the
 * authority for authorization, checkpoints, and GitHub writes; the runner only
 * runs the agent loop and returns a normalized result.
 */
export function createRemoteBriefRunner(options: RemoteBriefRunnerOptions): BriefRunner {
	const { transport } = options;
	const run = async <T extends RunnerBriefResult>(
		brief: RunnerBriefRequest,
		signal: AbortSignal,
	): Promise<T> => {
		const result = (await transport.runBrief(brief, signal)) as T;
		if (result.cacheMetrics && options.recordCacheMetrics) {
			await options.recordCacheMetrics(result.cacheMetrics).catch(() => undefined);
		}
		return result;
	};
	return {
		remoteUrl: options.remoteUrl,
		model: serializeBriefModel(options.model, options.thinking),
		reviewInstructions: options.instructions.review,
		workInstructions: options.instructions.work,
		reviewDiff: "git-diff-tool",
		getGitToken: () => options.getGitToken(),
		runReviewBrief: (brief, signal) => run<ReviewBriefResult>(brief, signal),
		runWorkBrief: (brief, signal) => run<WorkBriefResult>(brief, signal),
	};
}
