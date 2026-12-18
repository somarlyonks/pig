import {
	extractJsonObject,
	parseWorkContent,
	parseWorkRecord,
	type WorkResult,
} from "../agent/contract.ts";
import type { WorkBriefRequest, WorkBriefResult } from "../durable/runner-brief.ts";
import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import { sanitizeCommitMessage } from "../git-text.ts";

/**
 * The checkout operations that turn a finished work agent run into a publishable
 * result. A `JobWorkspace` satisfies it; a runner checkout satisfies it too, so
 * the commit, revert, and force rules exist once for every host.
 */
export interface WorkArtifactWorkspace {
	headCommit(): Promise<string>;
	resetSoftTo(sha: string): Promise<void>;
	readTextFile(path: string): Promise<string | null>;
	removePath(path: string): Promise<void>;
	listChangedPaths(): Promise<string[]>;
	revertWorkflowChanges(paths: string[]): Promise<{ reverted: string[] }>;
	commitAll(options: { message: string; name: string; email: string }): Promise<string | null>;
	pushBranch(options: { branch: string; force: boolean }): Promise<void>;
	resetConfig(): Promise<void>;
}

export function isNonFastForwardPushError(message: string): boolean {
	return /non-fast-forward|fetch first|failed to push some refs|cannot lock ref|rejected/i.test(message);
}

function commitMessageFor(brief: WorkBriefRequest, workResult: WorkResult | null): string {
	return sanitizeCommitMessage(
		workResult?.commitMessage ?? (workResult?.title || brief.fallbackCommitTitle),
		`PiG: ${brief.fallbackPrTitle}`,
	);
}

/**
 * Collects the change set a finished work agent produced and publishes it, or
 * explains why nothing was published. Every host runs this same sequence: parse
 * the result, drop uncommitted agent commits, strip `.pig`, revert disallowed
 * workflow edits, commit, then push with the target's force policy.
 */
export async function collectWorkResult(options: {
	workspace: WorkArtifactWorkspace;
	brief: WorkBriefRequest;
	baseSha: string;
	finalText: string;
	cacheMetrics?: PromptCacheMetrics;
}): Promise<WorkBriefResult> {
	const { workspace, brief, baseSha, finalText } = options;
	const metrics = options.cacheMetrics ? { cacheMetrics: options.cacheMetrics } : {};

	const workResult: WorkResult | null =
		parseWorkContent(await workspace.readTextFile(".pig/result.json")) ??
		parseWorkRecord(extractJsonObject(finalText));

	// Nothing to report means the agent never finished its own task, even if it
	// touched files. Publishing that would push a commit no checkpoint describes.
	if (!workResult && finalText.trim() === "") {
		return {
			kind: "work",
			briefId: brief.briefId,
			status: "failed",
			error: "Pi finished without producing a result.",
			retryable: true,
			baseSha,
			finalText,
			workResult: null,
			changedPaths: [],
			revertedWorkflows: [],
			commitSha: null,
			pushed: false,
			...metrics,
		};
	}

	if ((await workspace.headCommit()) !== baseSha) {
		await workspace.resetSoftTo(baseSha);
	}
	await workspace.removePath(".pig");
	await workspace.resetConfig();

	let changedPaths = await workspace.listChangedPaths();
	let revertedWorkflows: string[] = [];
	if (!brief.allowWorkflowChanges) {
		const guard = await workspace.revertWorkflowChanges(changedPaths);
		revertedWorkflows = guard.reverted;
		changedPaths = await workspace.listChangedPaths();
	}

	const finish = (commitSha: string | null, pushed: boolean): WorkBriefResult => ({
		kind: "work",
		briefId: brief.briefId,
		status: "done",
		error: null,
		retryable: false,
		baseSha,
		finalText,
		workResult,
		changedPaths: commitSha ? changedPaths : [],
		revertedWorkflows,
		commitSha,
		pushed,
		...metrics,
	});

	if (changedPaths.length === 0) {
		return finish(null, false);
	}

	const commitSha = await workspace.commitAll({
		message: commitMessageFor(brief, workResult),
		name: brief.commitAuthor.name,
		email: brief.commitAuthor.email,
	});
	if (!commitSha) {
		return finish(null, false);
	}

	try {
		await workspace.pushBranch({
			branch: brief.localBranch,
			force: brief.target !== "head",
		});
	} catch (pushError) {
		const message = pushError instanceof Error ? pushError.message : String(pushError);
		const staleHead = brief.target === "head" && isNonFastForwardPushError(message);
		return {
			kind: "work",
			briefId: brief.briefId,
			status: "failed",
			error: staleHead
				? "The pull request branch changed while PiG was working; retrying from the new head."
				: message,
			retryable: true,
			baseSha,
			finalText,
			workResult,
			changedPaths,
			revertedWorkflows,
			commitSha,
			pushed: false,
			...metrics,
		};
	}
	return finish(commitSha, true);
}
