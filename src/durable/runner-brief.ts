import type { Api, Model, ModelCost, ModelInputModality, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ReviewResult, WorkResult } from "../agent/contract.ts";
import type { DiffFile, DiffIndex } from "../diff.ts";
import type { PromptCacheMetrics } from "./prompt-cache.ts";
import type { WorkTarget } from "../jobs/types.ts";

/**
 * Serializable model metadata passed inside a runner brief so the runner can
 * talk back through the Worker's `/api/runner/model-proxy/<provider>/*` route
 * without holding any provider credentials or model-gateway configuration.
 */
export interface BriefModelSpec {
	provider: string;
	id: string;
	name: string;
	api: string;
	reasoning: boolean;
	input: ModelInputModality[];
	cost: ModelCost;
	contextWindow: number;
	maxTokens: number;
	thinking: ModelThinkingLevel | null;
	compat?: Record<string, unknown>;
	thinkingLevelMap?: Record<string, unknown>;
}

export function serializeBriefModel(
	model: Model<Api>,
	thinking: ModelThinkingLevel | null,
): BriefModelSpec {
	const spec: BriefModelSpec = {
		provider: model.provider,
		id: model.id,
		name: model.name,
		api: model.api,
		reasoning: model.reasoning,
		input: [...model.input],
		cost: { ...model.cost },
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		thinking,
	};
	if (model.compat && typeof model.compat === "object") {
		spec.compat = model.compat as Record<string, unknown>;
	}
	if (model.thinkingLevelMap && typeof model.thinkingLevelMap === "object") {
		spec.thinkingLevelMap = model.thinkingLevelMap as Record<string, unknown>;
	}
	return spec;
}

export interface SerializedDiffFile {
	path: string;
	leftLines: number[];
	rightLines: number[];
}

export interface SerializedDiffIndex {
	files: SerializedDiffFile[];
	additions: number;
	deletions: number;
	truncated: boolean;
}

export function serializeDiffIndex(index: DiffIndex): SerializedDiffIndex {
	const files: SerializedDiffFile[] = [];
	for (const file of index.files.values()) {
		files.push({
			path: file.path,
			leftLines: [...file.leftLines],
			rightLines: [...file.rightLines],
		});
	}
	return {
		files,
		additions: index.additions,
		deletions: index.deletions,
		truncated: index.truncated,
	};
}

export function deserializeDiffIndex(serialized: SerializedDiffIndex): DiffIndex {
	const files = new Map<string, DiffFile>();
	for (const entry of serialized.files) {
		files.set(entry.path, {
			path: entry.path,
			leftLines: new Set(entry.leftLines),
			rightLines: new Set(entry.rightLines),
		});
	}
	return {
		files,
		additions: serialized.additions,
		deletions: serialized.deletions,
		truncated: serialized.truncated,
	};
}

export interface ReviewBriefChangedFile {
	filename: string;
	status: string;
	additions: number;
	deletions: number;
}

export interface ReviewBriefRequest {
	kind: "review";
	briefId: string;
	jobId: string;
	repo: string;
	attempt: number;
	remoteUrl: string;
	gitToken: string;
	prNumber: number;
	baseRef: string;
	baseSha: string;
	headRef: string;
	headSha: string;
	title: string;
	body: string;
	author: string;
	focus: string | null;
	inlineContext: { path: string; line: number | null; body: string } | null;
	changedFiles: ReviewBriefChangedFile[];
	maxFindings: number;
	maxTurns: number;
	timeoutMs: number;
	model: BriefModelSpec;
	instructions: string;
	prompt: string;
}

export interface ReviewBriefResult {
	kind: "review";
	briefId: string;
	status: "done" | "failed" | "timeout" | "aborted";
	reason?: string;
	error: string | null;
	retryable: boolean;
	diffTooLarge?: boolean;
	review: ReviewResult | null;
	finalText: string;
	diffIndex?: SerializedDiffIndex | null;
	cacheMetrics?: PromptCacheMetrics;
}

export interface WorkBriefRequest {
	kind: "work";
	briefId: string;
	jobId: string;
	repo: string;
	attempt: number;
	remoteUrl: string;
	gitToken: string;
	checkoutRef: string;
	localBranch: string;
	defaultBranch: string;
	target: WorkTarget;
	allowWorkflowChanges: boolean;
	commitAuthor: { name: string; email: string };
	fallbackCommitTitle: string;
	fallbackPrTitle: string;
	maxTurns: number;
	timeoutMs: number;
	model: BriefModelSpec;
	instructions: string;
	prompt: string;
}

export interface WorkBriefResult {
	kind: "work";
	briefId: string;
	status: "done" | "failed" | "timeout" | "aborted";
	reason?: string;
	error: string | null;
	retryable: boolean;
	baseSha: string;
	finalText: string;
	workResult: WorkResult | null;
	changedPaths: string[];
	revertedWorkflows: string[];
	commitSha: string | null;
	pushed: boolean;
	cacheMetrics?: PromptCacheMetrics;
}

export type RunnerBriefRequest = ReviewBriefRequest | WorkBriefRequest;
export type RunnerBriefResult = ReviewBriefResult | WorkBriefResult;

export const RUNNER_MODEL_PROXY_PREFIX = "/api/runner/model-proxy/";

/** The empty shape of a work brief result; a caller fills in what it learned. */
export function workBriefResult(briefId: string, baseSha = ""): WorkBriefResult {
	return {
		kind: "work",
		briefId,
		status: "done",
		error: null,
		retryable: false,
		baseSha,
		finalText: "",
		workResult: null,
		changedPaths: [],
		revertedWorkflows: [],
		commitSha: null,
		pushed: false,
	};
}

/** The empty shape of a review brief result; a caller fills in what it learned. */
export function reviewBriefResult(briefId: string): ReviewBriefResult {
	return {
		kind: "review",
		briefId,
		status: "done",
		error: null,
		retryable: false,
		review: null,
		finalText: "",
	};
}

/** The result of a canceled brief, in the shape its kind promises. */
export function cancelledBriefResult(brief: RunnerBriefRequest): RunnerBriefResult {
	if (brief.kind === "review") {
		return {
			...reviewBriefResult(brief.briefId),
			status: "aborted",
			error: "The review brief was cancelled.",
			diffIndex: null,
		};
	}
	return {
		...workBriefResult(brief.briefId),
		status: "aborted",
		error: "The work brief was cancelled.",
	};
}
