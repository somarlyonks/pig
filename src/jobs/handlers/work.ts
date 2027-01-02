import type { WorkBriefRequest, WorkBriefResult } from "../../durable/runner-brief.ts";
import { branchSlug } from "../../git-text.ts";
import { assertBriefCompleted, buildBriefBase } from "../brief.ts";
import type { CodingJobContext, JobOutcome } from "../context.ts";
import { PermanentJobError } from "../errors.ts";
import type { WorkJobRequest, WorkTarget } from "../types.ts";
import { settleCall, unwrapSettled } from "./shared.ts";
import { checkpointFrom, type WorkCheckpoint } from "./work/checkpoint.ts";
import {
	assertPullRequestStillAtHead,
	fetchIssueContext,
	fetchIssueContextFromResolved,
	fetchPullRequestContext,
	publishWorkPullRequest,
	resolveAnchor,
	resolveBotCommitAuthor,
	type CommitAuthorIdentity,
	type ResolvedAnchor,
} from "./work/github.ts";
import { buildWorkPrompt, truncateText, type WorkSourceContext } from "./work/prompt.ts";

export { resolveBotCommitAuthor, type CommitAuthorIdentity };

function noChangesOutcome(
	request: WorkJobRequest,
	branch: string,
	summary: string,
	revertedWorkflows: string[],
): JobOutcome {
	const scope =
		request.source.type === "pull_request" ? "no commit was pushed" : "no pull request was opened";
	const reverted =
		revertedWorkflows.length > 0
			? ` PiG reverted workflow changes: ${revertedWorkflows.join(", ")}.`
			: "";
	return {
		comment: `PiG finished without changing any files, so ${scope}.${reverted}`,
		summary,
		result: { branch, noChanges: true, revertedWorkflows },
	};
}

function workBranch(
	context: CodingJobContext,
	anchorNumber: number,
	source: WorkSourceContext,
	target: WorkTarget,
): string {
	if (target === "head") return source.headRef;
	const short = context.job.id.slice(0, 8);
	const prefix = context.config.work.branchPrefix;
	if (target === "patch") return `${prefix}${anchorNumber}-patch-${short}`;
	return `${prefix}${anchorNumber}-${branchSlug(source.title)}-${short}`;
}

async function finalizePushedWork(
	context: CodingJobContext,
	checkpoint: WorkCheckpoint,
): Promise<JobOutcome> {
	const commitSha = checkpoint.commitSha;
	if (!commitSha) {
		throw new PermanentJobError("PiG lost track of the commit for this job.");
	}
	const summary = checkpoint.summary || "Changes are pushed.";
	const revertedWorkflows = checkpoint.revertedWorkflows ?? [];
	if (checkpoint.prUrl) {
		return {
			comment: `PiG already completed this request: ${checkpoint.prUrl}`,
			summary,
			result: {
				branch: checkpoint.branch,
				commitSha,
				prUrl: checkpoint.prUrl,
				prNumber: checkpoint.prNumber ?? null,
				duplicate: true,
			},
		};
	}

	context.signal.throwIfAborted();
	const anchorNumber = checkpoint.anchorNumber ?? null;
	if (anchorNumber === null) {
		throw new PermanentJobError("PiG lost track of the anchor for this job.");
	}
	if (checkpoint.target === "head") {
		const url = `https://github.com/${context.repoInfo.fullName}/pull/${anchorNumber}`;
		await context.setCheckpoint({
			...checkpoint,
			prUrl: url,
			prNumber: anchorNumber,
		} satisfies WorkCheckpoint);
		return {
			comment: `Pushed commit \`${commitSha.slice(0, 10)}\` to \`${checkpoint.branch}\`.\n\n${summary}`,
			summary,
			result: {
				branch: checkpoint.branch,
				commitSha,
				prNumber: anchorNumber,
				prUrl: url,
				revertedWorkflows,
			},
		};
	}

	const title = checkpoint.title?.trim() || `PiG changes for #${anchorNumber}`;
	const published = await publishWorkPullRequest({
		context,
		target: checkpoint.target,
		anchorNumber,
		branch: checkpoint.branch,
		baseRef: checkpoint.prBase ?? context.repoInfo.defaultBranch,
		draft: checkpoint.target === "patch",
		title,
		body: checkpoint.body ?? "",
		revertedWorkflows,
	});
	const finalSummary = checkpoint.summary || `Opened ${published.prUrl}.`;
	await context.setCheckpoint({
		...checkpoint,
		summary: finalSummary,
		...(published.prNumber !== null ? { prNumber: published.prNumber } : {}),
		prUrl: published.prUrl,
	} satisfies WorkCheckpoint);
	return {
		comment: `PiG opened a pull request: ${published.prUrl}\n\n${finalSummary}`,
		summary: finalSummary,
		result: {
			branch: checkpoint.branch,
			commitSha,
			prUrl: published.prUrl,
			prNumber: published.prNumber,
			revertedWorkflows,
		},
	};
}

async function fetchWorkPreflight(
	context: CodingJobContext,
	request: WorkJobRequest,
): Promise<{
	anchor: ResolvedAnchor;
	source: WorkSourceContext;
	commitAuthor: CommitAuthorIdentity;
	gitToken: string;
}> {
	const target = request.target;
	const brief = context.brief;
	const contextPromise = settleCall(async () => {
		const anchor = await resolveAnchor(context, request);
		const source =
			anchor.type === "pull_request"
				? await fetchPullRequestContext(context, anchor.number, {
						allowFork: target === "patch",
					})
				: anchor.issue
					? await fetchIssueContextFromResolved(
							context,
							anchor.issue,
							Boolean(anchor.newlyCreated),
						)
					: await fetchIssueContext(context, anchor.number);
		return { anchor, source };
	});
	const authorPromise = settleCall(() => resolveBotCommitAuthor(context));
	const tokenPromise = settleCall(() =>
		brief.getGitToken ? brief.getGitToken() : Promise.resolve(""),
	);

	const { anchor, source } = await unwrapSettled(contextPromise);
	const commitAuthor = await unwrapSettled(authorPromise);
	const gitToken = await unwrapSettled(tokenPromise);
	return { anchor, source, commitAuthor, gitToken };
}

function buildWorkBriefRequest(options: {
	context: CodingJobContext;
	request: WorkJobRequest;
	anchor: ResolvedAnchor;
	source: WorkSourceContext;
	commitAuthor: CommitAuthorIdentity;
	gitToken: string;
	branch: string;
}): WorkBriefRequest {
	const { context, request, anchor, source, commitAuthor, gitToken, branch } = options;
	const target = request.target;
	const checkoutRef =
		target === "new"
			? context.repoInfo.defaultBranch
			: target === "patch"
				? `refs/pull/${anchor.number}/head`
				: source.headRef;

	return {
		kind: "work",
		...buildBriefBase(context, gitToken),
		checkoutRef,
		localBranch: branch,
		defaultBranch: context.repoInfo.defaultBranch,
		target,
		allowWorkflowChanges: context.config.work.allowWorkflowChanges,
		commitAuthor,
		fallbackCommitTitle: source.title,
		fallbackPrTitle: source.title,
		maxTurns: 120,
		instructions: context.brief.workInstructions,
		prompt: buildWorkPrompt({ context, request, source, target }),
	};
}

async function finalizeWorkBriefResult(options: {
	context: CodingJobContext;
	request: WorkJobRequest;
	anchor: ResolvedAnchor;
	source: WorkSourceContext;
	branch: string;
	briefResult: WorkBriefResult;
}): Promise<JobOutcome> {
	const { context, request, anchor, source, branch, briefResult } = options;
	const target = request.target;

	// The pre-brief head check is omitted in favor of parallel setup + the non-force
	// push guard; this post-brief check catches PRs that closed, merged, or moved
	// before finalizing.
	if (target !== "new" && anchor.type === "pull_request") {
		const acceptedHead =
			target === "head" && briefResult.pushed && briefResult.commitSha
				? briefResult.commitSha
				: briefResult.baseSha;
		await assertPullRequestStillAtHead(context, anchor.number, acceptedHead, briefResult.baseSha);
	}

	const result = briefResult.workResult;
	const title =
		truncateText(result?.title ?? source.title, 200).replace(/\s+/g, " ").trim() ||
		`PiG changes for #${anchor.number}`;
	const body = (result?.body ?? briefResult.finalText).trim().slice(0, 40_000);
	const summary = truncateText(result?.summary ?? briefResult.finalText, 2000);
	const baseCheckpoint = {
		target,
		branch,
		anchorNumber: anchor.number,
		baseRef: source.baseRef,
		baseSha: briefResult.baseSha,
		prBase: target === "patch" ? source.headRef : context.repoInfo.defaultBranch,
		revertedWorkflows: briefResult.revertedWorkflows,
	};

	if (!briefResult.commitSha || !briefResult.pushed) {
		const noChangeSummary = summary || "No changes were needed.";
		await context.setCheckpoint({
			status: "no_changes",
			...baseCheckpoint,
			summary: noChangeSummary,
		} satisfies WorkCheckpoint);
		return noChangesOutcome(request, branch, noChangeSummary, briefResult.revertedWorkflows);
	}

	await context.crashHooks?.afterPushBeforeCheckpoint?.({
		branch,
		commitSha: briefResult.commitSha,
	});
	const pushed: WorkCheckpoint = {
		status: "pushed",
		...baseCheckpoint,
		commitSha: briefResult.commitSha,
		title,
		body,
		summary,
	};
	await context.setCheckpoint(pushed);
	return finalizePushedWork(context, pushed);
}

export async function runWorkJob(context: CodingJobContext): Promise<JobOutcome> {
	const request = context.request as WorkJobRequest;
	const checkpoint = checkpointFrom(context.checkpoint);

	if (checkpoint?.status === "no_changes") {
		return noChangesOutcome(
			request,
			checkpoint.branch,
			checkpoint.summary ?? "No changes were needed.",
			checkpoint.revertedWorkflows ?? [],
		);
	}
	if (checkpoint?.status === "pushed") {
		return finalizePushedWork(context, checkpoint);
	}

	const { anchor, source, commitAuthor, gitToken } = await fetchWorkPreflight(context, request);
	const branch = workBranch(context, anchor.number, source, request.target);
	source.branch = branch;

	const workBrief = buildWorkBriefRequest({
		context,
		request,
		anchor,
		source,
		commitAuthor,
		gitToken,
		branch,
	});

	await context.addEvent("info", "Starting Pi work");
	// Cancellation is the transport's job: `runWorkBrief` cancels the brief when
	// this signal aborts, and `abortPhase` covers a restarted Durable Object.
	const briefResult: WorkBriefResult = await context.brief.runWorkBrief(workBrief, context.signal);
	assertBriefCompleted(briefResult, "Pi could not finish this work request.");

	return finalizeWorkBriefResult({ context, request, anchor, source, branch, briefResult });
}
