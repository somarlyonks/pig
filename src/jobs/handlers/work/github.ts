import { errorMessage } from "../../../error-text.ts";
import type { GitHubIssue, GitHubIssueComment } from "../../../github/types.ts";
import type { CodingJobContext } from "../../context.ts";
import { PermanentJobError, TransientJobError } from "../../errors.ts";
import type { WorkJobRequest, WorkTarget } from "../../types.ts";
import { assertPullRequestOpen, settleCall, unwrapSettled } from "../shared.ts";
import { anchorNumberFrom } from "./checkpoint.ts";
import {
	formatConversation,
	formatReviewThread,
	truncateText,
	type WorkSourceContext,
} from "./prompt.ts";

export interface CommitAuthorIdentity {
	name: string;
	email: string;
}

export interface ResolvedAnchor {
	type: "issue" | "pull_request";
	number: number;
	title: string | null;
	issue?: GitHubIssue;
	newlyCreated?: boolean;
}

export interface PublishResult {
	prUrl: string;
	prNumber: number | null;
}

const botUserIdCache = new WeakMap<CodingJobContext["octokit"], Map<string, number>>();
const ANCHOR_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ANCHOR_TITLE = "PiG request";

async function lookupBotUserId(
	context: Pick<CodingJobContext, "octokit" | "logger">,
	botLogin: string,
): Promise<number | null> {
	try {
		const { data } = await context.octokit.users.getByUsername({
			username: botLogin,
		});
		if (typeof data?.id === "number" && Number.isInteger(data.id) && data.id > 0) {
			return data.id;
		}
	} catch (error) {
		context.logger.warn("Could not resolve bot user id for commit author", {
			botLogin,
			error: errorMessage(error),
		});
	}
	return null;
}

/**
 * Resolves the GitHub App bot user's numeric ID so GitHub links the commit
 * author/committer to the `[bot]` account and renders its avatar. The noreply
 * address requires the bot user's ID (`GET /users/<slug>[bot]`), not the App ID.
 */
export async function resolveBotCommitAuthor(
	context: Pick<CodingJobContext, "octokit" | "appSlug" | "appId" | "logger">,
): Promise<CommitAuthorIdentity> {
	const botLogin = `${context.appSlug}[bot]`;
	let botUserId: number | null = null;
	if (typeof context.octokit.users?.getByUsername === "function") {
		const cached = botUserIdCache.get(context.octokit)?.get(botLogin);
		if (cached !== undefined) {
			botUserId = cached;
		} else {
			// Cache only settled plain numbers (never an in-flight Promise) so reused
			// clients on Cloudflare Workers never share an I/O promise across requests.
			botUserId = await lookupBotUserId(context, botLogin);
			if (botUserId !== null) {
				let clientCache = botUserIdCache.get(context.octokit);
				if (!clientCache) {
					clientCache = new Map<string, number>();
					botUserIdCache.set(context.octokit, clientCache);
				}
				clientCache.set(botLogin, botUserId);
			}
		}
	}
	return {
		name: botLogin,
		email: `${botUserId ?? context.appId}+${botLogin}@users.noreply.github.com`,
	};
}

function anchorMarker(jobId: string): string {
	return `<!-- pig-anchor-${jobId} -->`;
}

function assertIssueOpen(issue: GitHubIssue): void {
	if (issue.pull_request) {
		throw new PermanentJobError("This comment is on a pull request, not an issue.");
	}
	if (issue.state !== "open") {
		throw new PermanentJobError("This issue is closed.");
	}
}

function buildIssueContext(
	context: CodingJobContext,
	issue: GitHubIssue,
	comments: GitHubIssueComment[],
	number = issue.number,
): WorkSourceContext {
	assertIssueOpen(issue);
	const { defaultBranch } = context.repoInfo;
	return {
		sourceType: "issue",
		number,
		title: issue.title,
		body: issue.body ?? "",
		author: issue.user?.login ?? "unknown",
		baseRef: defaultBranch,
		headRef: defaultBranch,
		conversation: formatConversation(context, comments, 10),
		reviewThread: "",
		branch: "",
	};
}

export async function fetchIssueContext(
	context: CodingJobContext,
	number: number,
): Promise<WorkSourceContext> {
	const { owner, name: repo } = context.repoInfo;
	const issuePromise = settleCall(() =>
		context.octokit.issues.get({ owner, repo, issue_number: number }),
	);
	const commentsPromise = settleCall(() =>
		context.octokit.issues.listComments({ owner, repo, issue_number: number, per_page: 50 }),
	);
	const { data: issue } = await unwrapSettled(issuePromise);
	assertIssueOpen(issue);
	const { data: comments } = await unwrapSettled(commentsPromise);
	return buildIssueContext(context, issue, comments, number);
}

export async function fetchIssueContextFromResolved(
	context: CodingJobContext,
	issue: GitHubIssue,
	newlyCreated: boolean,
): Promise<WorkSourceContext> {
	if (newlyCreated) {
		return buildIssueContext(context, issue, []);
	}
	assertIssueOpen(issue);
	const { owner, name: repo } = context.repoInfo;
	const { data: comments } = await context.octokit.issues.listComments({
		owner,
		repo,
		issue_number: issue.number,
		per_page: 50,
	});
	return buildIssueContext(context, issue, comments);
}

export async function fetchPullRequestContext(
	context: CodingJobContext,
	number: number,
	options: { allowFork: boolean },
): Promise<WorkSourceContext> {
	const { owner, name: repo } = context.repoInfo;
	const pullRequestPromise = settleCall(() =>
		context.octokit.pulls.get({ owner, repo, pull_number: number }),
	);
	const commentsPromise = settleCall(() =>
		context.octokit.issues.listComments({ owner, repo, issue_number: number, per_page: 50 }),
	);
	const reviewsPromise = settleCall(() =>
		context.octokit.pulls.listReviews({ owner, repo, pull_number: number, per_page: 20 }),
	);
	const reviewCommentsPromise = settleCall(() =>
		context.octokit.pulls.listReviewComments({ owner, repo, pull_number: number, per_page: 50 }),
	);

	const { data: pullRequest } = await unwrapSettled(pullRequestPromise);
	assertPullRequestOpen(pullRequest);
	const sameRepository =
		pullRequest.head.repo?.full_name.toLowerCase() === context.repoInfo.fullName.toLowerCase();
	if (!sameRepository && !options.allowFork) {
		throw new PermanentJobError(
			"This pull request comes from a fork. PiG cannot push to fork branches; ask on an issue, or use the patch target.",
		);
	}
	if (pullRequest.head.ref === context.repoInfo.defaultBranch) {
		throw new PermanentJobError("PiG will not commit to the default branch.");
	}

	const { data: comments } = await unwrapSettled(commentsPromise);
	const { data: reviews } = await unwrapSettled(reviewsPromise);
	const { data: reviewComments } = await unwrapSettled(reviewCommentsPromise);

	return {
		sourceType: "pull_request",
		number,
		title: pullRequest.title,
		body: pullRequest.body ?? "",
		author: pullRequest.user?.login ?? "unknown",
		baseRef: pullRequest.base.ref,
		headRef: pullRequest.head.ref,
		conversation: formatConversation(context, comments, 8),
		reviewThread: formatReviewThread(reviews, reviewComments),
		branch: pullRequest.head.ref,
	};
}

export async function publishWorkPullRequest(options: {
	context: CodingJobContext;
	target: WorkTarget;
	anchorNumber: number;
	branch: string;
	baseRef: string;
	draft: boolean;
	title: string;
	body: string;
	revertedWorkflows: string[];
}): Promise<PublishResult> {
	const { context } = options;
	const { owner, name: repo } = context.repoInfo;
	const { data: existing } = await context.octokit.pulls.list({
		owner,
		repo,
		head: `${owner}:${options.branch}`,
		state: "open",
		per_page: 10,
	});

	const bodyParts = [options.body.trim() || `Resolves #${options.anchorNumber}.`];
	if (options.target === "new" && !new RegExp(`closes\\s+#${options.anchorNumber}\\b`, "i").test(options.body)) {
		bodyParts.push(`Closes #${options.anchorNumber}`);
	}
	if (options.target === "patch") {
		bodyParts.push(`Patch for #${options.anchorNumber}.`);
	}
	bodyParts.push(`_Opened by PiG for @${context.request.actor}._`);
	if (options.revertedWorkflows.length > 0) {
		bodyParts.push(
			`_PiG reverted changes to workflow files because the GitHub App lacks the Workflows permission: ${options.revertedWorkflows.join(", ")}._`,
		);
	}
	const body = bodyParts.join("\n\n");

	const existingPull = existing.find((pull) => pull.head.ref === options.branch);
	if (existingPull) {
		const { data: updated } = await context.octokit.pulls.update({
			owner,
			repo,
			pull_number: existingPull.number,
			title: options.title,
			body,
			base: options.baseRef,
		});
		return { prUrl: updated.html_url, prNumber: updated.number };
	}

	const { data: created } = await context.octokit.pulls.create({
		owner,
		repo,
		head: options.branch,
		base: options.baseRef,
		title: options.title,
		body,
		draft: options.draft,
	});
	return { prUrl: created.html_url, prNumber: created.number };
}

async function findAnchorIssue(
	context: CodingJobContext,
	marker: string,
): Promise<GitHubIssue | null> {
	const { owner, name } = context.repoInfo;
	const { data } = await context.octokit.issues.listForRepo({
		owner,
		repo: name,
		state: "all",
		creator: `${context.appSlug}[bot]`,
		since: new Date(context.job.createdAt - ANCHOR_LOOKBACK_MS).toISOString(),
		sort: "created",
		direction: "asc",
		per_page: 100,
	});
	const match = data.find(
		(issue) => typeof issue.body === "string" && issue.body.includes(marker),
	);
	return match ?? null;
}

async function createAnchorIssue(
	context: CodingJobContext,
	request: WorkJobRequest,
	marker: string,
): Promise<GitHubIssue> {
	const title =
		truncateText(request.source.title, 200).replace(/\s+/g, " ").trim() ||
		DEFAULT_ANCHOR_TITLE;
	const body = [
		request.instructions,
		"",
		`_Requested by @${request.actor} through the PiG console._`,
		marker,
	].join("\n");
	const { owner, name } = context.repoInfo;
	const { data } = await context.octokit.issues.create({
		owner,
		repo: name,
		title,
		body,
	});
	return {
		number: data.number,
		title: data.title ?? title,
		body: data.body ?? body,
		state: "open",
		...(data.html_url ? { html_url: data.html_url } : {}),
		user: { login: `${context.appSlug}[bot]` },
	};
}

export async function resolveAnchor(
	context: CodingJobContext,
	request: WorkJobRequest,
): Promise<ResolvedAnchor> {
	const source = request.source;
	if (source.type === "issue" || source.type === "pull_request") {
		return { type: source.type, number: source.number, title: source.title };
	}
	const recorded = anchorNumberFrom(context.checkpoint);
	if (recorded !== null) {
		context.setProgressAnchor(recorded);
		return { type: "issue", number: recorded, title: source.title };
	}
	const marker = anchorMarker(context.job.id);
	const found = await findAnchorIssue(context, marker);
	const newlyCreated = found === null;
	const issue = found ?? (await createAnchorIssue(context, request, marker));
	if (newlyCreated) {
		await context.addEvent("info", `Created anchor issue #${issue.number}`);
	}
	await context.setCheckpoint({ anchorNumber: issue.number });
	context.setProgressAnchor(issue.number);
	return {
		type: "issue",
		number: issue.number,
		title: source.title,
		issue,
		newlyCreated,
	};
}

/**
 * Rejects an attempt whose pull request moved under it. `acceptedHead` allows
 * the commit this attempt just pushed; `originalHead` allows an untouched base.
 */
export async function assertPullRequestStillAtHead(
	context: CodingJobContext,
	pullNumber: number,
	acceptedHead: string,
	originalHead?: string,
): Promise<void> {
	context.signal.throwIfAborted();
	const { data } = await context.octokit.pulls.get({
		owner: context.repoInfo.owner,
		repo: context.repoInfo.name,
		pull_number: pullNumber,
	});
	assertPullRequestOpen(data, "This pull request was closed or merged while PiG was working.");
	const allowed = new Set([acceptedHead, ...(originalHead ? [originalHead] : [])]);
	if (!allowed.has(data.head.sha)) {
		throw new TransientJobError(
			"The pull request branch changed while PiG was working; retrying from the new head.",
		);
	}
}
