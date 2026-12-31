import type { DiffIndex } from "../diff.ts";
import type { GitHubClient } from "../github/app.ts";
import { repoDigest } from "../repositories.ts";
import { PermanentJobError, TransientJobError } from "./errors.ts";
import type {
	BriefModelSpec,
	ReviewBriefChangedFile,
	ReviewBriefRequest,
	ReviewBriefResult,
	WorkBriefRequest,
	WorkBriefResult,
} from "../durable/runner-brief.ts";

/**
 * The result of host-side review setup that has to happen before the review
 * prompt is built, because it decides both the prompt's diff note and whether
 * a review can run at all.
 */
export type ReviewPreparation =
	| {
			status: "ready";
			diffTruncated: boolean;
			changedFiles?: ReviewBriefChangedFile[];
			diffIndex?: DiffIndex;
	  }
	| { status: "diff_too_large" };

/** Everything a review needs before its prompt exists. */
export type ReviewPreparationInput = Pick<
	ReviewBriefRequest,
	| "prNumber"
	| "baseRef"
	| "baseSha"
	| "headRef"
	| "headSha"
	| "title"
	| "body"
	| "author"
	| "focus"
	| "inlineContext"
> & {
	changedFiles?: ReviewBriefChangedFile[];
	maxFiles?: number;
};

/**
 * One coding attempt, wherever it executes. Handlers build the brief and the
 * prompt; the host decides whether the agent loop runs in this process (Node)
 * or in a remote runner, and returns a normalized result either way.
 */
export interface BriefRunner {
	readonly remoteUrl: string;
	readonly model: BriefModelSpec;
	readonly reviewInstructions: string;
	readonly workInstructions: string;
	/** How the review agent reads the diff: a checkout file, or a local `git_diff` tool. */
	readonly reviewDiff: "checkout-file" | "git-diff-tool";
	prepareReview?(input: ReviewPreparationInput): Promise<ReviewPreparation>;
	runReviewBrief(brief: ReviewBriefRequest, signal: AbortSignal): Promise<ReviewBriefResult>;
	runWorkBrief(brief: WorkBriefRequest, signal: AbortSignal): Promise<WorkBriefResult>;
	/** Present only when the brief travels to another host that has to clone. */
	getGitToken?(): Promise<string>;
}

/**
 * The runner's key for one attempt's brief. The Durable Object dispatches, caches
 * results, and cancels by this id, so it is built here and nowhere else: a
 * cancellation must name exactly the brief a dispatch created.
 *
 * A runner serves several repositories and keys its in-flight map, its cached
 * outcome documents, and its checkouts by this id alone, while a task id only
 * counts up inside one repository's Durable Object. The repository therefore has
 * to be part of the key.
 *
 * `repo` is the string admission stored (`input.repo` / `job.repo`), which is
 * already canonical; it still goes through `repoDigest`, so a caller that spells a
 * repository differently cannot address a second cache entry or checkout.
 */
export function briefIdFor(repo: string, jobId: string, attempt: number): string {
	return `${repoDigest(repo)}-${jobId}:a${attempt}`;
}

/**
 * Populates the eight base fields shared by work and review briefs.
 *
 * `briefId` is keyed by the admitted repository string (`job.repo`), the same
 * one the cancellation path uses: `repoInfo.fullName` is GitHub's casing,
 * which need not match what admission stored.
 */
export function buildBriefBase<
	TContext extends {
		job: { id: string; repo: string; attempts: number };
		repoInfo: { fullName: string };
		settings: { timeoutMs: number };
		brief: Pick<BriefRunner, "remoteUrl" | "model">;
	},
>(context: TContext, gitToken: string) {
	return {
		briefId: briefIdFor(context.job.repo, context.job.id, context.job.attempts),
		jobId: context.job.id,
		repo: context.repoInfo.fullName,
		attempt: context.job.attempts,
		remoteUrl: context.brief.remoteUrl,
		gitToken,
		timeoutMs: context.settings.timeoutMs,
		model: context.brief.model,
	};
}

export async function fetchPullRequestDiff(
	octokit: GitHubClient,
	repo: { owner: string; name: string },
	pullNumber: number,
	options?: { onEmpty?: (message: string) => Error },
): Promise<string> {
	const response = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
		owner: repo.owner,
		repo: repo.name,
		pull_number: pullNumber,
		headers: { accept: "application/vnd.github.diff" },
	});
	const diff = typeof response.data === "string" ? response.data : "";
	if (!diff) {
		const message = "GitHub returned an empty diff for this pull request.";
		throw options?.onEmpty ? options.onEmpty(message) : new Error(message);
	}
	return diff;
}

/**
 * Turns a brief's normalized status into the error a handler must throw. A
 * cancelled brief is an abort, a retryable failure is transient, and anything
 * else is permanent — one rule for every kind of brief.
 */
export function assertBriefCompleted(
	result: { status: "done" | "failed" | "timeout" | "aborted"; error: string | null; retryable: boolean },
	fallback: string,
): void {
	if (result.status === "aborted") {
		throw new Error(result.error ?? "The brief was cancelled.");
	}
	if (result.status === "done") return;
	const message = result.error ?? fallback;
	if (result.retryable) {
		throw new TransientJobError(message);
	}
	throw new PermanentJobError(message);
}
