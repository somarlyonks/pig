import type { ReviewResult } from "../../agent/contract.ts";
import type { DiffIndex } from "../../diff.ts";
import type { ReviewBriefRequest, ReviewBriefResult } from "../../durable/runner-brief.ts";
import { asRecord } from "../../json.ts";
import { assertBriefCompleted, buildBriefBase } from "../brief.ts";
import { skippedOutcome, type CodingJobContext, type JobOutcome } from "../context.ts";
import { PermanentJobError, TransientJobError } from "../errors.ts";
import type { ReviewJobRequest } from "../types.ts";
import { assertPullRequestOpen, isPullRequestClosedOrMerged } from "./shared.ts";
import {
	buildReviewBody,
	commentsForReview,
	decideReviewEvent,
	formatDiffSummary,
	normalizeFindings,
} from "./review/formatting.ts";
import {
	findExistingReview,
	reactAutoReviewStarted,
	removeAutoReviewReaction,
	resolveDiffIndex,
	resolveReviewSetup,
	startReviewPrefetch,
	submitPullRequestReview,
	type PrefetchedReviewSetup,
	type ReviewPullRequest,
} from "./review/github.ts";
import { buildReviewPrompt } from "./review/prompt.ts";

const BASE_REVIEW_TURNS = 40;
const MAX_REVIEW_TURNS = 160;

/**
 * A review has no shell: every file it inspects costs a turn, so a fixed budget
 * runs out on a large change before it has read enough to be useful.
 */
export function reviewTurnBudget(changedFiles: number): number {
	return Math.min(MAX_REVIEW_TURNS, BASE_REVIEW_TURNS + Math.max(0, changedFiles));
}

/** "turn_limit" alone tells nobody why it happened or what to do next. */
export function reviewTurnLimitMessage(changedFiles: number, budget: number): string {
	return (
		`This pull request changes ${changedFiles} files, which needs more than the ${budget}-turn review budget. ` +
		"Ask for a narrower review, for example `@pig review focus on <the files that matter>`, or split the pull request."
	);
}

interface ReviewCheckpoint {
	reviewUrl: string;
	headSha: string;
	summary: string;
	event: string;
	findings: number;
}

function checkpointFrom(checkpoint: unknown): ReviewCheckpoint | null {
	const record = asRecord(checkpoint);
	if (
		!record ||
		typeof record.reviewUrl !== "string" ||
		typeof record.headSha !== "string" ||
		typeof record.summary !== "string"
	) {
		return null;
	}
	return {
		reviewUrl: record.reviewUrl,
		headSha: record.headSha,
		summary: record.summary,
		event: typeof record.event === "string" ? record.event : "COMMENT",
		findings: typeof record.findings === "number" ? record.findings : 0,
	};
}

function duplicateReviewOutcome(
	auto: boolean,
	comment: string,
	summary: string,
	details: { reviewUrl: string; headSha: string; event: string; findings: number },
): JobOutcome {
	return {
		comment: auto ? null : comment,
		summary,
		result: { ...details, duplicate: true },
	};
}

function checkReviewPreflight(
	context: CodingJobContext,
	request: ReviewJobRequest,
	pullRequest: ReviewPullRequest,
): JobOutcome | null {
	assertPullRequestOpen(pullRequest);
	if (request.auto && request.headSha && request.headSha !== pullRequest.head.sha) {
		return skippedOutcome(
			"The pull request changed after this review was queued; a newer event will review it.",
		);
	}
	if (request.auto && pullRequest.draft && context.config.review.skipDrafts) {
		return skippedOutcome("Draft pull requests are skipped.");
	}
	return null;
}

async function recordExistingReview(
	context: CodingJobContext,
	request: ReviewJobRequest,
	pullRequest: ReviewPullRequest,
	existingReview: { url: string; state: string },
): Promise<JobOutcome> {
	const shortSha = pullRequest.head.sha.slice(0, 10);
	const summary = `PiG already reviewed commit ${shortSha}.`;
	const details = {
		reviewUrl: existingReview.url,
		headSha: pullRequest.head.sha,
		event: existingReview.state,
		findings: 0,
	};
	await context.setCheckpoint({
		...details,
		summary,
		demoted: 0,
		pullNumber: pullRequest.number,
	});
	return duplicateReviewOutcome(
		request.auto,
		`PiG already reviewed commit \`${shortSha}\`: ${existingReview.url}`,
		summary,
		details,
	);
}

export async function runReviewJob(context: CodingJobContext): Promise<JobOutcome> {
	const request = context.request as ReviewJobRequest;
	const { owner, name: repo } = context.repoInfo;

	if (request.auto && !context.config.review.auto) {
		return skippedOutcome("Automatic reviews are disabled in .pig.yml.");
	}

	const { data: pullRequest } = await context.octokit.pulls.get({
		owner,
		repo,
		pull_number: request.source.number,
	});
	const preflightSkip = checkReviewPreflight(context, request, pullRequest);
	if (preflightSkip) return preflightSkip;

	const existing = checkpointFrom(context.checkpoint);
	if (existing) {
		return duplicateReviewOutcome(
			request.auto,
			`PiG already posted this review: ${existing.reviewUrl}`,
			`Review already posted for ${existing.headSha.slice(0, 10)}.`,
			existing,
		);
	}

	// Skip re-reviewing a commit PiG already reviewed unless the user supplied an
	// explicit focus or inline review-thread context asking for a targeted look.
	const hasExtraFocus = Boolean(request.focus?.trim() || request.trigger.reviewComment);
	const existingReviewPromise = hasExtraFocus
		? Promise.resolve(null)
		: findExistingReview(context, pullRequest.number, pullRequest.head.sha);

	// Overlap read-only setup calls with the duplicate-review check. Deliberate
	// tradeoff: on the duplicate-review short-circuit path, remote mode discards
	// up to 3 `pulls.listFiles` pages (and a cached `getGitToken` call) in
	// exchange for saving a full serial round trip on every non-duplicate review.
	// Wrapping in `settleCall` prevents unhandled rejections if `existingReview`
	// short-circuits or throws before `executeReview` unwraps them.
	const prefetched = startReviewPrefetch(context, pullRequest);

	const existingReview = await existingReviewPromise;
	if (existingReview) {
		return recordExistingReview(context, request, pullRequest, existingReview);
	}

	const reactionPromise: Promise<number | null> = request.auto
		? reactAutoReviewStarted(context, pullRequest.number)
		: Promise.resolve(null);
	try {
		return await executeReview(context, request, pullRequest, prefetched);
	} finally {
		const reactionId = await reactionPromise;
		if (reactionId !== null) {
			await removeAutoReviewReaction(context, pullRequest.number, reactionId);
		}
	}
}

function assertReviewBriefSucceeded(
	briefResult: ReviewBriefResult,
	changedFilesCount: number,
	budget: number,
): void {
	if (briefResult.status !== "done" && briefResult.reason === "turn_limit") {
		throw new PermanentJobError(reviewTurnLimitMessage(changedFilesCount, budget));
	}
	assertBriefCompleted(briefResult, "Pi could not finish this review.");
}

function diffTooLargeOutcome(request: ReviewJobRequest): JobOutcome {
	if (request.auto) {
		return skippedOutcome("The pull request diff is too large for an automatic review.");
	}
	throw new PermanentJobError("The pull request diff is too large to review.");
}

async function executeReview(
	context: CodingJobContext,
	request: ReviewJobRequest,
	pullRequest: ReviewPullRequest,
	prefetched: PrefetchedReviewSetup,
): Promise<JobOutcome> {
	const brief = context.brief;
	const pr = {
		prNumber: pullRequest.number,
		baseRef: pullRequest.base.ref,
		baseSha: pullRequest.base.sha,
		headRef: pullRequest.head.ref,
		headSha: pullRequest.head.sha,
		title: pullRequest.title,
		body: pullRequest.body ?? "",
		author: pullRequest.user?.login ?? "unknown",
		focus: request.focus,
		inlineContext: request.trigger.reviewComment,
	};

	const setup = await resolveReviewSetup(context, pullRequest, pr, prefetched);
	if (setup.status === "diff_too_large") {
		return diffTooLargeOutcome(request);
	}
	const { preparation, changedFiles, gitToken } = setup;
	const diffSummary = formatDiffSummary(changedFiles);
	const budget = reviewTurnBudget(changedFiles.length);
	const reviewBrief: ReviewBriefRequest = {
		kind: "review",
		...buildBriefBase(context, gitToken),
		...pr,
		changedFiles,
		maxFindings: context.config.review.maxFindings,
		maxTurns: budget,
		instructions: brief.reviewInstructions,
		diffIndexFormat: "ranges",
		prompt: buildReviewPrompt({
			context,
			request,
			...pr,
			changedFiles,
			diffSummary,
			diffTruncated: preparation.diffTruncated,
			useGitDiffTool: brief.reviewDiff === "git-diff-tool",
		}),
	};

	await context.addEvent("info", "Starting Pi review");
	// As for work: `runReviewBrief` cancels on abort, and `abortPhase` covers a
	// restarted Durable Object.
	const result: ReviewBriefResult = await brief.runReviewBrief(reviewBrief, context.signal);

	if (result.diffTooLarge) {
		return diffTooLargeOutcome(request);
	}
	assertReviewBriefSucceeded(result, changedFiles.length, budget);
	if (!result.review) {
		throw new TransientJobError("Pi did not produce a valid review result.");
	}

	const diffIndex = await resolveDiffIndex(
		context,
		pullRequest.number,
		result.review.findings.length,
		preparation,
		result,
	);
	return finalizeReview(context, request, pullRequest, result.review, diffIndex);
}

async function finalizeReview(
	context: CodingJobContext,
	request: ReviewJobRequest,
	pullRequest: { number: number; head: { sha: string; ref: string } },
	parsed: ReviewResult,
	diffIndex: DiffIndex,
): Promise<JobOutcome> {
	const { owner, name: repo } = context.repoInfo;

	const normalized = normalizeFindings(parsed, diffIndex, context.config.review.maxFindings);
	const event = decideReviewEvent(
		parsed,
		normalized.inline,
		context.config.review.requestChangesOn,
		context.config.review.allowApprove,
	);
	const body = buildReviewBody(parsed.summary, normalized.inline, normalized.demoted, pullRequest.head.sha);
	const comments = commentsForReview(normalized.inline);

	const { data: latestPullRequest } = await context.octokit.pulls.get({
		owner,
		repo,
		pull_number: pullRequest.number,
	});
	if (isPullRequestClosedOrMerged(latestPullRequest)) {
		if (request.auto) return skippedOutcome("The pull request was closed or merged while it was being reviewed.");
		throw new PermanentJobError("This pull request is closed or merged.");
	}
	if (latestPullRequest.head.sha !== pullRequest.head.sha) {
		if (request.auto) return skippedOutcome("The pull request head changed while it was being reviewed.");
		throw new TransientJobError("The pull request head changed while PiG was reviewing it; retrying.");
	}

	context.signal.throwIfAborted();
	const reviewUrl = await submitPullRequestReview({
		context,
		pullNumber: pullRequest.number,
		headSha: pullRequest.head.sha,
		body,
		event,
		comments,
		inlineFindings: normalized.inline,
	});
	await context.crashHooks?.afterReviewBeforeCheckpoint?.({ reviewUrl, headSha: pullRequest.head.sha });

	const summary = `Reviewed pull request #${pullRequest.number}: ${normalized.inline.length} inline finding${normalized.inline.length === 1 ? "" : "s"}, ${normalized.demoted.length} not posted inline.`;
	const result = {
		reviewUrl,
		headSha: pullRequest.head.sha,
		event,
		findings: normalized.inline.length,
		demoted: normalized.demoted.length,
		pullNumber: pullRequest.number,
	};
	await context.setCheckpoint({ ...result, summary });
	return {
		comment: request.auto ? null : `PiG posted a review: ${reviewUrl}`,
		summary,
		result,
	};
}
