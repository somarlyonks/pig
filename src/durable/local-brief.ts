import type { Context } from "@earendil-works/chord/context";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Extension, Harness, ModelRef, TaskId } from "@earendil-works/pi-durable";
import type { GitHubClient } from "../github/app.ts";
import type { RepositoryInfo } from "../github/repo.ts";
import type { Logger } from "../logger.ts";
import {
	extractJsonObject,
	parseReviewContent,
	parseReviewRecord,
	type ReviewResult,
} from "../agent/contract.ts";
import { extractChangedFiles, parseDiff, truncateDiff } from "../diff.ts";
import type {
	BriefRunner,
	ReviewPreparation,
	ReviewPreparationInput,
} from "../jobs/brief.ts";
import { PermanentJobError } from "../jobs/errors.ts";
import { collectWorkResult } from "../jobs/work-artifact.ts";
import { isCheckoutPathError } from "./repo-workspace.ts";
import type { JobWorkspace } from "./workspace.ts";
import {
	runDurableAgent,
	type AgentRunOptions,
	type AgentRunResult,
} from "./agent.ts";
import {
	MAX_DIFF_PARSE_BYTES,
	caughtBriefResult,
	defaultBranchRefusal,
	formatReviewContextJson,
	incompleteBriefResult,
	reviewBriefResult,
	serializeBriefModel,
	type ReviewBriefRequest,
	type ReviewBriefResult,
	workBriefResult,
	type WorkBriefRequest,
	type WorkBriefResult,
} from "./runner-brief.ts";
import { errorMessage } from "../error-text.ts";

const MAX_DIFF_PROMPT_BYTES = 512 * 1024;

/** Everything an in-process Node host needs to build a `LocalBriefRunner` for one job attempt. */
export interface LocalBriefRunnerOptions {
	logger: Logger;
	harness: Harness;
	octokit: GitHubClient;
	repoInfo: RepositoryInfo;
	jobId: string;
	taskId: TaskId;
	attempt: number;
	model: Model<Api>;
	thinking: ModelThinkingLevel | null;
	/** Per-kind agent instructions, so every host shares one definition. */
	instructions: { work: string; review: string };
	toolExtensions: { work: Extension; review: Extension };
	workspace: JobWorkspace;
	context: Context;
	remoteUrl: string;
	addEvent(level: string, message: string): Promise<void>;
	/**
	 * The agent loop to run for a brief. Defaults to one durable conversation in
	 * this process; tests and embedders can substitute it.
	 */
	runAgent?(options: AgentRunOptions): Promise<AgentRunResult>;
}

export type LocalBriefRunnerFactory = (options: LocalBriefRunnerOptions) => BriefRunner;

function modelRef(options: LocalBriefRunnerOptions): ModelRef {
	return { provider: options.model.provider, modelId: options.model.id };
}

async function fetchPullRequestDiff(
	octokit: GitHubClient,
	repoInfo: LocalBriefRunnerOptions["repoInfo"],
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
 */
export class LocalBriefRunner implements BriefRunner {
	readonly remoteUrl: string;
	readonly model: BriefRunner["model"];
	readonly reviewInstructions: string;
	readonly workInstructions: string;
	readonly reviewDiff = "checkout-file" as const;
	private readonly options: LocalBriefRunnerOptions;
	private readonly workspace: JobWorkspace;
	private readonly toolExtensions: LocalBriefRunnerOptions["toolExtensions"];
	private prepared: { repoDir: string } | null = null;

	constructor(options: LocalBriefRunnerOptions) {
		this.options = options;
		this.workspace = options.workspace;
		this.toolExtensions = options.toolExtensions;
		this.remoteUrl = options.remoteUrl;
		this.model = serializeBriefModel(options.model, options.thinking);
		this.reviewInstructions = options.instructions.review;
		this.workInstructions = options.instructions.work;
	}

	async prepareReview(input: ReviewPreparationInput): Promise<ReviewPreparation> {
		const { options } = this;
		const [diffResult, checkoutResult] = await Promise.allSettled([
			fetchPullRequestDiff(options.octokit, options.repoInfo, input.prNumber),
			this.workspace.prepareCheckout({
				ref: `pull/${input.prNumber}/head`,
				detached: true,
				depth: 10,
			}),
		]);
		if (diffResult.status === "rejected") {
			throw diffResult.reason;
		}
		const diffText = diffResult.value;
		if (Buffer.byteLength(diffText, "utf8") > MAX_DIFF_PARSE_BYTES) {
			return { status: "diff_too_large" };
		}
		if (checkoutResult.status === "rejected") {
			throw checkoutResult.reason;
		}
		const { repoDir } = checkoutResult.value;
		const diffIndex = parseDiff(diffText);
		const changedFiles = input.changedFiles ?? extractChangedFiles(diffIndex, input.maxFiles);
		const diffForPrompt = truncateDiff(diffText, MAX_DIFF_PROMPT_BYTES);
		try {
			await this.workspace.removePath(".pig/review.json");
			const diffNote = diffForPrompt.truncated
				? "\n\n... diff truncated for prompt size. Read the changed files for the remainder.\n"
				: "\n";
			await this.workspace.writeFile(".pig/context/pr.diff", diffForPrompt.text + diffNote);
			await this.workspace.writeFile(
				".pig/context/pr.json",
				formatReviewContextJson({ ...input, changedFiles }),
			);
		} catch (error) {
			if (isCheckoutPathError(error)) {
				throw new PermanentJobError(errorMessage(error));
			}
			throw error;
		}
		this.prepared = { repoDir };
		return { status: "ready", diffTruncated: diffForPrompt.truncated, changedFiles, diffIndex };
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
			if (run.status !== "done") {
				return incompleteBriefResult(reviewBriefResult(brief.briefId), run);
			}
			const review: ReviewResult | null =
				parseReviewContent(await this.workspace.readTextFile(".pig/review.json")) ??
				parseReviewRecord(extractJsonObject(run.finalText));
			return {
				...reviewBriefResult(brief.briefId),
				review,
				finalText: run.finalText,
				...(run.cacheMetrics ? { cacheMetrics: run.cacheMetrics } : {}),
			};
		} catch (error) {
			return caughtBriefResult(reviewBriefResult(brief.briefId), {
				aborted: signal.aborted,
				error,
				retryable: !isCheckoutPathError(error),
			});
		}
	}

	async runWorkBrief(brief: WorkBriefRequest, signal: AbortSignal): Promise<WorkBriefResult> {
		const refusal = defaultBranchRefusal(brief);
		if (refusal) return refusal;
		const workspace = this.workspace;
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
				return incompleteBriefResult(workBriefResult(brief.briefId, baseSha), run);
			}

			// Awaited so a rejection reaches the catch below instead of escaping it.
			return await collectWorkResult({
				workspace,
				brief,
				baseSha,
				finalText: run.finalText,
				...(run.cacheMetrics ? { cacheMetrics: run.cacheMetrics } : {}),
			});
		} catch (error) {
			return caughtBriefResult(workBriefResult(brief.briefId, baseSha), {
				aborted: signal.aborted,
				error,
				retryable: true,
			});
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
				toolExtensions: this.toolExtensions,
				initConversation: (tx, conversationId) =>
					this.workspace.initConversation(tx, conversationId),
				logger: options.logger,
			},
			runOptions,
			options.context,
		);
	}
}

export function createLocalBriefRunner(options: LocalBriefRunnerOptions): BriefRunner {
	return new LocalBriefRunner(options);
}
