import type { ReviewResult } from "../agent/contract.ts";
import type { ReviewSplitPlan, ReviewSplitPlanInput, ReviewSynthesisInput } from "../agent/review-split.ts";
import type { BriefRunner, BriefRunnerOptions } from "../jobs/brief.ts";
import type { PromptCacheMetrics } from "./prompt-cache.ts";
import {
	serializeBriefModel,
	type ReviewBriefRequest,
	type ReviewBriefResult,
	type WorkBriefRequest,
	type WorkBriefResult,
} from "./runner-brief.ts";

/**
 * A brief executed by the remote coding runner. The Durable Object stays the
 * authority for authorization, checkpoints, split planning, synthesis, and
 * GitHub writes; the runner only runs the agent loop and returns a normalized
 * result.
 */
export class RemoteBriefRunner implements BriefRunner {
	readonly remoteUrl: string;
	readonly model: BriefRunner["model"];
	readonly reviewInstructions: string;
	readonly workInstructions: string;
	readonly reviewDiff = "git-diff-tool" as const;
	planReviewSplit?: (input: ReviewSplitPlanInput) => Promise<ReviewSplitPlan>;
	synthesizeReview?: (input: ReviewSynthesisInput) => Promise<ReviewResult>;
	private readonly options: BriefRunnerOptions;
	private readonly transport;

	constructor(options: BriefRunnerOptions) {
		if (!options.transport?.runBrief) {
			throw new Error("A remote brief runner needs a transport with runBrief().");
		}
		this.options = options;
		this.transport = options.transport;
		this.remoteUrl = options.remoteUrl;
		this.model = serializeBriefModel(options.model, options.thinking);
		this.reviewInstructions = options.instructions.review;
		this.workInstructions = options.instructions.work;
		if (options.planReviewSplit) this.planReviewSplit = options.planReviewSplit;
		if (options.synthesizeReview) this.synthesizeReview = options.synthesizeReview;
	}

	async getGitToken(): Promise<string> {
		return this.options.getGitToken();
	}

	async cancelBrief(briefId: string): Promise<void> {
		if (this.transport.cancelBrief) {
			await this.transport.cancelBrief(briefId);
		}
	}

	async recordCacheMetrics(metrics: PromptCacheMetrics): Promise<void> {
		await this.options.recordCacheMetrics(metrics);
	}

	runReviewBrief(brief: ReviewBriefRequest, signal: AbortSignal): Promise<ReviewBriefResult> {
		return this.transport.runBrief!(brief, signal) as Promise<ReviewBriefResult>;
	}

	runWorkBrief(brief: WorkBriefRequest, signal: AbortSignal): Promise<WorkBriefResult> {
		return this.transport.runBrief!(brief, signal) as Promise<WorkBriefResult>;
	}
}

export function createRemoteBriefRunner(options: BriefRunnerOptions): BriefRunner {
	return new RemoteBriefRunner(options);
}
