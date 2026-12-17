import type { Octokit } from "@octokit/rest";
import type { ModelRef } from "@earendil-works/pi-durable";
import {
	extractJsonObject,
	parseReviewContent,
	parseReviewRecord,
	parseWorkContent,
	parseWorkRecord,
	type ReviewResult,
	type WorkResult,
} from "../agent/contract.ts";
import { parseDiff, truncateDiff, type DiffIndex } from "../diff.ts";
import { sanitizeCommitMessage } from "../git-text.ts";
import type {
	BriefRunner,
	BriefRunnerOptions,
	ReviewPreparation,
	ReviewPreparationInput,
} from "../jobs/brief.ts";
import type { AgentRunResult } from "../jobs/context.ts";
import { runDurableAgent } from "./agent.ts";
import {
	serializeBriefModel,
	serializeDiffIndex,
	type ReviewBriefRequest,
	type ReviewBriefResult,
	type WorkBriefRequest,
	type WorkBriefResult,
} from "./runner-brief.ts";

const MAX_DIFF_PARSE_BYTES = 5 * 1024 * 1024;
const MAX_DIFF_PROMPT_BYTES = 512 * 1024;

function modelRef(options: BriefRunnerOptions): ModelRef {
	return { provider: options.model.provider, modelId: options.model.id };
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function fetchPullRequestDiff(
	octokit: Octokit,
	repoInfo: BriefRunnerOptions["repoInfo"],
	pullNumber: number,
): Promise<string> {
	const response = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
		owner: repoInfo.owner,
		repo: repoInfo.name,
		pull_number: pullNumber,
		headers: { accept: "application/vnd.github.diff" },
	});
	const diff = typeof response.data === "string" ? response.data : "";
	if (!diff) {
		throw new Error("GitHub returned an empty diff for this pull request.");
	}
	return diff;
}

/**
 * Executes a brief in this process: one durable conversation plus the Git
 * choreography PiG owns. Mirrors the runner's brief result contract exactly, so
 * handlers cannot tell which host ran the attempt.
 *
 * A review brief is single-pass and shares the one prepared checkout, so this
 * runner must not be given a split plan until it prepares a checkout per group.
 */
export class LocalBriefRunner implements BriefRunner {
	readonly remoteUrl: string;
	readonly model: BriefRunner["model"];
	readonly reviewInstructions: string;
	readonly workInstructions: string;
	readonly reviewDiff = "checkout-file" as const;
	private readonly options: BriefRunnerOptions;
	private prepared: { repoDir: string; diffIndex: DiffIndex } | null = null;

	constructor(options: BriefRunnerOptions) {
		this.options = options;
		this.remoteUrl = options.remoteUrl;
		this.model = serializeBriefModel(options.model, options.thinking);
		this.reviewInstructions = options.instructions.review;
		this.workInstructions = options.instructions.work;
	}

	async cancelBrief(_briefId: string): Promise<void> {
		// The job task owns the conversation and aborts it on cancellation.
	}

	async prepareReview(input: ReviewPreparationInput): Promise<ReviewPreparation> {
		const { options } = this;
		const diffText = await fetchPullRequestDiff(options.octokit, options.repoInfo, input.prNumber);
		if (Buffer.byteLength(diffText, "utf8") > MAX_DIFF_PARSE_BYTES) {
			return { status: "diff_too_large" };
		}
		const diffForPrompt = truncateDiff(diffText, MAX_DIFF_PROMPT_BYTES);
		const { repoDir } = await options.workspace.prepareCheckout({
			ref: `pull/${input.prNumber}/head`,
			detached: true,
			depth: 10,
		});
		const diffNote = diffForPrompt.truncated
			? "\n\n... diff truncated for prompt size. Read the changed files for the remainder.\n"
			: "\n";
		await options.workspace.writeFile(".pig/context/pr.diff", diffForPrompt.text + diffNote);
		await options.workspace.writeFile(
			".pig/context/pr.json",
			JSON.stringify(
				{
					number: input.prNumber,
					title: input.title,
					body: input.body.slice(0, 20_000),
					author: input.author,
					base: input.baseRef,
					baseSha: input.baseSha,
					head: input.headRef,
					headSha: input.headSha,
					changedFiles: input.changedFiles,
				},
				null,
				2,
			),
		);
		this.prepared = { repoDir, diffIndex: parseDiff(diffText) };
		return { status: "ready", diffTruncated: diffForPrompt.truncated };
	}

	async runReviewBrief(
		brief: ReviewBriefRequest,
		signal: AbortSignal,
	): Promise<ReviewBriefResult> {
		const prepared = this.prepared;
		if (!prepared) {
			throw new Error("prepareReview() must run before runReviewBrief().");
		}
		try {
			const run = await this.#run(brief, "review", prepared.repoDir, signal);
			const diffIndex = serializeDiffIndex(prepared.diffIndex);
			if (run.status !== "done") {
				return {
					kind: "review",
					briefId: brief.briefId,
					status: run.status,
					...(run.reason ? { reason: run.reason } : {}),
					error: run.error,
					retryable: run.retryable,
					review: null,
					finalText: run.finalText,
					diffIndex,
					...(run.cacheMetrics ? { cacheMetrics: run.cacheMetrics } : {}),
				};
			}
			const review: ReviewResult | null =
				parseReviewContent(await this.options.workspace.readTextFile(".pig/review.json")) ??
				parseReviewRecord(extractJsonObject(run.finalText));
			return {
				kind: "review",
				briefId: brief.briefId,
				status: "done",
				error: null,
				retryable: false,
				review,
				finalText: run.finalText,
				diffIndex,
				...(run.cacheMetrics ? { cacheMetrics: run.cacheMetrics } : {}),
			};
		} catch (error) {
			if (signal.aborted) {
				return {
					kind: "review",
					briefId: brief.briefId,
					status: "aborted",
					error: "The review brief was cancelled.",
					retryable: false,
					review: null,
					finalText: "",
				};
			}
			return {
				kind: "review",
				briefId: brief.briefId,
				status: "failed",
				error: describeError(error),
				retryable: true,
				review: null,
				finalText: "",
			};
		}
	}

	async runWorkBrief(brief: WorkBriefRequest, signal: AbortSignal): Promise<WorkBriefResult> {
		if (brief.localBranch === brief.defaultBranch) {
			return {
				...emptyWorkResult(brief.briefId, ""),
				status: "failed",
				error: "Refusing to work directly on the repository default branch.",
				retryable: false,
			};
		}
		const { options } = this;
		const workspace = options.workspace;
		let baseSha = "";
		try {
			const checkout = await workspace.prepareCheckout({
				ref: brief.checkoutRef,
				localBranch: brief.localBranch,
				depth: 30,
			});
			baseSha = checkout.baseSha;
			const run = await this.#run(brief, "work", checkout.repoDir, signal);
			if (run.status !== "done") {
				return {
					...emptyWorkResult(brief.briefId, baseSha),
					status: run.status,
					...(run.reason ? { reason: run.reason } : {}),
					error: run.error,
					retryable: run.retryable,
					finalText: run.finalText,
					...(run.cacheMetrics ? { cacheMetrics: run.cacheMetrics } : {}),
				};
			}

			const workResult: WorkResult | null =
				parseWorkContent(await workspace.readTextFile(".pig/result.json")) ??
				parseWorkRecord(extractJsonObject(run.finalText));

			// Nothing to report means the agent never finished its own task, even if
			// it touched files. Publishing that would push a commit no checkpoint
			// describes.
			if (!workResult && run.finalText.trim() === "") {
				return {
					...emptyWorkResult(brief.briefId, baseSha),
					status: "failed",
					error: "Pi finished without producing a result.",
					retryable: true,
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
				finalText: run.finalText,
				workResult,
				changedPaths: commitSha ? changedPaths : [],
				revertedWorkflows,
				commitSha,
				pushed,
				...(run.cacheMetrics ? { cacheMetrics: run.cacheMetrics } : {}),
			});

			if (changedPaths.length === 0) {
				return finish(null, false);
			}

			const commitSha = await workspace.commitAll({
				message: sanitizeCommitMessage(
					workResult?.commitMessage ?? (workResult?.title || brief.fallbackCommitTitle),
					`PiG: ${brief.fallbackPrTitle}`,
				),
				name: brief.commitAuthor.name,
				email: brief.commitAuthor.email,
			});
			if (!commitSha) {
				return finish(null, false);
			}

			try {
				await workspace.pushBranch({ branch: brief.localBranch, force: brief.target !== "head" });
			} catch (pushError) {
				const message = describeError(pushError);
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
					finalText: run.finalText,
					workResult,
					changedPaths,
					revertedWorkflows,
					commitSha,
					pushed: false,
					...(run.cacheMetrics ? { cacheMetrics: run.cacheMetrics } : {}),
				};
			}
			return finish(commitSha, true);
		} catch (error) {
			if (signal.aborted) {
				return {
					...emptyWorkResult(brief.briefId, baseSha),
					status: "aborted",
					error: "The work brief was cancelled.",
					retryable: false,
				};
			}
			return {
				...emptyWorkResult(brief.briefId, baseSha),
				status: "failed",
				error: describeError(error),
				retryable: true,
			};
		}
	}

	async #run(
		brief: ReviewBriefRequest | WorkBriefRequest,
		tools: "work" | "review",
		repoDir: string,
		signal: AbortSignal,
	): Promise<AgentRunResult> {
		const options = this.options;
		const runOptions = {
			cwd: repoDir,
			prompt: brief.prompt,
			tools,
			timeoutMs: brief.timeoutMs,
			maxTurns: brief.maxTurns,
			signal,
			onLog: (message: string) => void options.addEvent("debug", message),
		};
		if (options.runAgent) {
			return options.runAgent(runOptions);
		}
		return runDurableAgent(
			{
				harness: options.harness,
				jobId: options.jobId,
				taskId: options.taskId,
				attempt: options.attempt,
				model: modelRef(options),
				thinking: options.thinking,
				maxTurns: brief.maxTurns,
				instructions: brief.instructions,
				toolExtensions: options.toolExtensions,
				initConversation: (tx, conversationId) =>
					options.workspace.initConversation(tx, conversationId),
				logger: options.logger,
			},
			runOptions,
			options.context,
		);
	}
}

function isNonFastForwardPushError(message: string): boolean {
	return /non-fast-forward|fetch first|rejected/i.test(message);
}

function emptyWorkResult(briefId: string, baseSha: string): WorkBriefResult {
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

export function createLocalBriefRunner(options: BriefRunnerOptions): BriefRunner {
	return new LocalBriefRunner(options);
}
