import type { Api, Model, ModelCost, ModelInputModality, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ReviewFinding, ReviewResult, WorkResult } from "../agent/contract.ts";
import type { DiffFile, DiffIndex } from "../diff.ts";
import type { PromptCacheMetrics } from "./prompt-cache.ts";
import type { WorkTarget } from "../jobs/types.ts";
import { errorMessage } from "../error-text.ts";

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

export type DiffLineRange = [start: number, end: number];
export type SerializedDiffLines = DiffLineRange[] | number[];
export type DiffIndexFormat = "flat" | "ranges";

/** Maximum unified diff size parsed in-process or on a runner (5 MiB). */
export const MAX_DIFF_PARSE_BYTES = 5 * 1024 * 1024;

/**
 * Upper bound on total expanded line entries across a single `SerializedDiffIndex`.
 * Generous for `MAX_DIFF_PARSE_BYTES` (5 MiB) while preventing corrupt or adversarial
 * ranges such as `[1, 1_000_000_000]` from stalling or OOMing the Durable Object.
 */
export const MAX_DECODED_DIFF_LINES = 500_000;

export interface SerializedDiffFile {
	path: string;
	leftLines: SerializedDiffLines;
	rightLines: SerializedDiffLines;
}

export interface SerializedDiffIndex {
	files: SerializedDiffFile[];
	additions: number;
	deletions: number;
	truncated: boolean;
}

function encodeLineRanges(lines: Iterable<number>): DiffLineRange[] {
	const sorted = [...lines].sort((a, b) => a - b);
	if (sorted.length === 0) return [];
	const ranges: DiffLineRange[] = [];
	let start = sorted[0]!;
	let end = start;
	for (let index = 1; index < sorted.length; index += 1) {
		const line = sorted[index]!;
		if (line === end) continue;
		if (line === end + 1) {
			end = line;
		} else {
			ranges.push([start, end]);
			start = line;
			end = line;
		}
	}
	ranges.push([start, end]);
	return ranges;
}

function decodeLineRanges(
	entries: readonly (number | readonly [number, number])[],
	budget: { remaining: number },
): Set<number> {
	const lines = new Set<number>();
	if (budget.remaining <= 0) return lines;
	for (const entry of entries) {
		if (budget.remaining <= 0) break;
		if (typeof entry === "number") {
			if (Number.isInteger(entry) && entry >= 1) {
				lines.add(entry);
				budget.remaining -= 1;
			}
			continue;
		}
		if (Array.isArray(entry) && entry.length >= 2) {
			const start = entry[0];
			const end = entry[1];
			if (
				typeof start === "number" &&
				typeof end === "number" &&
				Number.isInteger(start) &&
				Number.isInteger(end) &&
				start >= 1 &&
				start <= end
			) {
				const count = end - start + 1;
				if (count > budget.remaining) {
					continue;
				}
				budget.remaining -= count;
				for (let line = start; line <= end; line += 1) {
					lines.add(line);
				}
			}
		}
	}
	return lines;
}

function serializeDiffFile(file: DiffFile, format: DiffIndexFormat): SerializedDiffFile {
	return {
		path: file.path,
		leftLines: format === "flat" ? [...file.leftLines] : encodeLineRanges(file.leftLines),
		rightLines: format === "flat" ? [...file.rightLines] : encodeLineRanges(file.rightLines),
	};
}

/**
 * Collects candidate `DiffIndex` keys for review findings using the same
 * trimming and leading `a/` / `b/` stripping rules as `normalizePath`, keeping
 * both the raw trimmed path and stripped path so valid findings are never dropped.
 */
export function collectFindingDiffPaths(findings: readonly Pick<ReviewFinding, "path">[]): Set<string> {
	const paths = new Set<string>();
	for (const finding of findings) {
		const trimmed = finding.path.trim();
		if (!trimmed) continue;
		paths.add(trimmed);
		const withoutPrefix = trimmed.replace(/^[ab]\//, "");
		if (withoutPrefix) {
			paths.add(withoutPrefix);
		}
	}
	return paths;
}

export function serializeDiffIndex(
	index: DiffIndex,
	format: DiffIndexFormat = "ranges",
	pathFilter?: ReadonlySet<string>,
): SerializedDiffIndex {
	const files: SerializedDiffFile[] = [];
	if (pathFilter !== undefined) {
		for (const path of pathFilter) {
			const file = index.files.get(path);
			if (!file) continue;
			files.push(serializeDiffFile(file, format));
		}
	} else {
		for (const file of index.files.values()) {
			files.push(serializeDiffFile(file, format));
		}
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
	const budget = { remaining: MAX_DECODED_DIFF_LINES };
	for (const entry of serialized.files) {
		files.set(entry.path, {
			path: entry.path,
			leftLines: decodeLineRanges(entry.leftLines, budget),
			rightLines: decodeLineRanges(entry.rightLines, budget),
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
	diffIndexFormat?: DiffIndexFormat;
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

/** Returns a failed work brief result if the brief targets the default branch. */
export function defaultBranchRefusal(brief: WorkBriefRequest): WorkBriefResult | null {
	if (brief.localBranch !== brief.defaultBranch) return null;
	return {
		...workBriefResult(brief.briefId),
		status: "failed",
		error: "Refusing to work directly on the repository default branch.",
	};
}

/** The result of a canceled brief, in the shape its kind promises. */
export function cancelledBriefResult(brief: ReviewBriefRequest): ReviewBriefResult;
export function cancelledBriefResult(brief: WorkBriefRequest): WorkBriefResult;
export function cancelledBriefResult(brief: RunnerBriefRequest): RunnerBriefResult;
export function cancelledBriefResult(brief: RunnerBriefRequest): RunnerBriefResult {
	if (brief.kind === "review") {
		return {
			...reviewBriefResult(brief.briefId),
			status: "aborted",
			error: "The review brief was cancelled.",
		};
	}
	return {
		...workBriefResult(brief.briefId),
		status: "aborted",
		error: "The work brief was cancelled.",
	};
}

export function incompleteBriefResult<T extends ReviewBriefResult | WorkBriefResult>(
	base: T,
	run: {
		status: "done" | "failed" | "timeout" | "aborted";
		reason?: string | undefined;
		error: string | null;
		retryable: boolean;
		finalText: string;
		cacheMetrics?: PromptCacheMetrics | undefined;
	},
): T {
	return {
		...base,
		status: run.status,
		...(run.reason ? { reason: run.reason } : {}),
		error: run.error,
		retryable: run.retryable,
		finalText: run.finalText,
		...(run.cacheMetrics ? { cacheMetrics: run.cacheMetrics } : {}),
	};
}

export function caughtBriefResult<T extends ReviewBriefResult | WorkBriefResult>(
	base: T,
	params: {
		aborted: boolean;
		abortedMessage?: string;
		error: unknown;
		retryable: boolean;
	},
): T {
	if (params.aborted) {
		return {
			...base,
			status: "aborted",
			error: params.abortedMessage ?? `The ${base.kind} brief was cancelled.`,
		};
	}
	return {
		...base,
		status: "failed",
		error: errorMessage(params.error),
		retryable: params.retryable,
	};
}

export function formatReviewContextJson(pr: {
	prNumber: number;
	title: string;
	body: string;
	author: string;
	baseRef: string;
	baseSha: string;
	headRef: string;
	headSha: string;
	changedFiles: ReviewBriefChangedFile[];
}): string {
	return JSON.stringify(
		{
			number: pr.prNumber,
			title: pr.title,
			body: pr.body.slice(0, 20_000),
			author: pr.author,
			base: pr.baseRef,
			baseSha: pr.baseSha,
			head: pr.headRef,
			headSha: pr.headSha,
			changedFiles: pr.changedFiles,
		},
		null,
		2,
	);
}
