import type { ReviewFinding } from "../../../agent/contract.ts";
import { parseDiff, type DiffIndex } from "../../../diff.ts";
import {
	deserializeDiffIndex,
	type ReviewBriefChangedFile,
	type ReviewBriefResult,
} from "../../../durable/runner-brief.ts";
import type { GitHubClient } from "../../../github/app.ts";
import { fetchPullRequestDiff, type ReviewPreparation } from "../../brief.ts";
import type { CodingJobContext } from "../../context.ts";
import { TransientJobError } from "../../errors.ts";
import type { ReviewJobRequest } from "../../types.ts";
import { settleCall, unwrapSettled, type SettledResult } from "../shared.ts";
import { formatFallbackReviewBody, type ReviewCommentPayload } from "./formatting.ts";

export const MAX_REVIEW_FILES = 300;

export type ReadyReviewPreparation = Extract<ReviewPreparation, { status: "ready" }>;

export interface ReviewPullRequest {
	number: number;
	state: string;
	merged?: boolean | null;
	draft?: boolean;
	title: string;
	body: string | null;
	user: { login: string } | null;
	base: { ref: string; sha: string };
	head: { sha: string; ref: string };
	changed_files?: number;
}

export type PrefetchedReviewSetup =
	| {
			mode: "prepare";
			prepareReview: NonNullable<CodingJobContext["brief"]["prepareReview"]>;
			gitToken: Promise<SettledResult<string>>;
	  }
	| {
			mode: "remote";
			gitToken: Promise<SettledResult<string>>;
			changedFiles: Promise<SettledResult<ReviewBriefChangedFile[]>>;
	  };

export function startReviewPrefetch(
	context: CodingJobContext,
	pullRequest: ReviewPullRequest,
): PrefetchedReviewSetup {
	const { owner, name: repo } = context.repoInfo;
	const gitToken = settleCall(() =>
		context.brief.getGitToken ? context.brief.getGitToken() : Promise.resolve(""),
	);
	if (context.brief.prepareReview) {
		return {
			mode: "prepare",
			prepareReview: context.brief.prepareReview.bind(context.brief),
			gitToken,
		};
	}
	return {
		mode: "remote",
		gitToken,
		changedFiles: settleCall(() =>
			fetchChangedFiles(
				context.octokit,
				owner,
				repo,
				pullRequest.number,
				pullRequest.changed_files,
			),
		),
	};
}

export async function resolveReviewSetup(
	context: CodingJobContext,
	pullRequest: ReviewPullRequest,
	pr: {
		prNumber: number;
		baseRef: string;
		baseSha: string;
		headRef: string;
		headSha: string;
		title: string;
		body: string;
		author: string;
		focus: string | null;
		inlineContext: ReviewJobRequest["trigger"]["reviewComment"];
	},
	prefetched: PrefetchedReviewSetup,
): Promise<
	| { status: "diff_too_large" }
	| {
			status: "ready";
			preparation: ReadyReviewPreparation;
			changedFiles: ReviewBriefChangedFile[];
			gitToken: string;
	  }
> {
	if (prefetched.mode === "prepare") {
		const [preparation, gitToken] = await Promise.all([
			prefetched.prepareReview({ ...pr, maxFiles: MAX_REVIEW_FILES }),
			unwrapSettled(prefetched.gitToken),
		]);
		if (preparation.status === "diff_too_large") {
			return { status: "diff_too_large" };
		}
		const { owner, name: repo } = context.repoInfo;
		const changedFiles = preparation.changedFiles
			? preparation.changedFiles.slice(0, MAX_REVIEW_FILES)
			: await fetchChangedFiles(
					context.octokit,
					owner,
					repo,
					pullRequest.number,
					pullRequest.changed_files,
				);
		return { status: "ready", preparation, changedFiles, gitToken };
	}

	const [changedFiles, gitToken] = await Promise.all([
		unwrapSettled(prefetched.changedFiles),
		unwrapSettled(prefetched.gitToken),
	]);
	return {
		status: "ready",
		preparation: { status: "ready", diffTruncated: false },
		changedFiles,
		gitToken,
	};
}

export async function resolveDiffIndex(
	context: CodingJobContext,
	pullNumber: number,
	findingsCount: number,
	preparation: ReadyReviewPreparation,
	result: ReviewBriefResult,
): Promise<DiffIndex> {
	if (findingsCount === 0) {
		return { files: new Map(), additions: 0, deletions: 0, truncated: false };
	}
	if (preparation.diffIndex) return preparation.diffIndex;
	if (result.diffIndex) return deserializeDiffIndex(result.diffIndex);
	return fetchDiffIndex(context, pullNumber);
}

export async function fetchChangedFiles(
	octokit: GitHubClient,
	owner: string,
	repo: string,
	pullNumber: number,
	expectedCount?: number,
): Promise<ReviewBriefChangedFile[]> {
	const maxPages = Math.ceil(MAX_REVIEW_FILES / 100);
	const fetchPage = (page: number) =>
		octokit.pulls.listFiles({
			owner,
			repo,
			pull_number: pullNumber,
			per_page: 100,
			page,
		});
	const pageCount =
		expectedCount !== undefined && Number.isInteger(expectedCount) && expectedCount >= 0
			? Math.max(1, Math.min(maxPages, Math.ceil(expectedCount / 100)))
			: 1;
	const pages = await Promise.all(
		Array.from({ length: pageCount }, (_, index) => fetchPage(index + 1)),
	);
	const files: ReviewBriefChangedFile[] = [];
	const pushPage = (
		data: { filename: string; status: string; additions: number; deletions: number }[],
	) => {
		for (const file of data) {
			files.push({
				filename: file.filename,
				status: file.status,
				additions: file.additions,
				deletions: file.deletions,
			});
		}
	};
	for (const { data } of pages) {
		pushPage(data);
	}
	// Self-correct if `changed_files` was omitted, stale, or a push landed before
	// `pulls.listFiles`: a full last page means more files may follow.
	let lastPageLength = pages[pages.length - 1]?.data.length ?? 0;
	for (let page = pageCount + 1; lastPageLength >= 100 && page <= maxPages; page += 1) {
		const { data } = await fetchPage(page);
		pushPage(data);
		lastPageLength = data.length;
	}
	return files.slice(0, MAX_REVIEW_FILES);
}

export async function findExistingReview(
	context: CodingJobContext,
	pullNumber: number,
	headSha: string,
): Promise<{ url: string; state: string } | null> {
	const botLogin = `${context.appSlug}[bot]`.toLowerCase();
	for (let page = 1; page <= 5; page += 1) {
		const { data: reviews } = await context.octokit.pulls.listReviews({
			owner: context.repoInfo.owner,
			repo: context.repoInfo.name,
			pull_number: pullNumber,
			per_page: 100,
			page,
		});
		const match = reviews.find(
			(review) =>
				review.user?.login?.toLowerCase() === botLogin &&
				review.commit_id === headSha &&
				review.state !== "DISMISSED" &&
				review.state !== "PENDING",
		);
		if (match) return { url: match.html_url, state: match.state };
		if (reviews.length < 100) break;
	}
	return null;
}

export async function reactAutoReviewStarted(
	context: CodingJobContext,
	pullNumber: number,
): Promise<number | null> {
	if (typeof context.octokit.reactions?.createForIssue !== "function") return null;
	try {
		const { data } = await context.octokit.reactions.createForIssue({
			owner: context.repoInfo.owner,
			repo: context.repoInfo.name,
			issue_number: pullNumber,
			content: "eyes",
		});
		return typeof data?.id === "number" ? data.id : null;
	} catch (error) {
		context.logger.warn("Could not add eyes reaction for automatic review", {
			pullNumber,
			error,
		});
		return null;
	}
}

export async function removeAutoReviewReaction(
	context: CodingJobContext,
	pullNumber: number,
	reactionId: number,
): Promise<void> {
	if (typeof context.octokit.reactions?.deleteForIssue !== "function") return;
	try {
		await context.octokit.reactions.deleteForIssue({
			owner: context.repoInfo.owner,
			repo: context.repoInfo.name,
			issue_number: pullNumber,
			reaction_id: reactionId,
		});
	} catch (error) {
		context.logger.warn("Could not remove eyes reaction after automatic review", {
			pullNumber,
			reactionId,
			error,
		});
	}
}

/** The review brief normally returns the diff index; fall back to GitHub for a host that cannot. */
export async function fetchDiffIndex(
	context: CodingJobContext,
	pullNumber: number,
): Promise<DiffIndex> {
	const diffText = await fetchPullRequestDiff(context.octokit, context.repoInfo, pullNumber, {
		onEmpty: (message) => new TransientJobError(message),
	});
	return parseDiff(diffText);
}

export async function submitPullRequestReview(options: {
	context: CodingJobContext;
	pullNumber: number;
	headSha: string;
	body: string;
	event: "APPROVE" | "COMMENT" | "REQUEST_CHANGES";
	comments: ReviewCommentPayload[];
	inlineFindings: ReviewFinding[];
}): Promise<string> {
	const { context, pullNumber, headSha, body, event, comments, inlineFindings } = options;
	const { owner, name: repo } = context.repoInfo;
	try {
		const review = await context.octokit.pulls.createReview({
			owner,
			repo,
			pull_number: pullNumber,
			commit_id: headSha,
			body,
			event,
			comments,
		});
		return review.data.html_url;
	} catch (error) {
		if ((error as { status?: number }).status !== 422 || comments.length === 0) {
			throw error;
		}
		context.logger.warn("Inline review comments were rejected; retrying as a single review body", {
			error,
		});
		const review = await context.octokit.pulls.createReview({
			owner,
			repo,
			pull_number: pullNumber,
			commit_id: headSha,
			body: formatFallbackReviewBody(body, inlineFindings),
			event,
			comments: [],
		});
		return review.data.html_url;
	}
}
