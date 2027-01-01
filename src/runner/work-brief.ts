import type { Extension } from "@earendil-works/pi-durable";
import { RepoWorkspace } from "../durable/repo-workspace.ts";
import {
	caughtBriefResult,
	defaultBranchRefusal,
	incompleteBriefResult,
	workBriefResult,
	type WorkBriefRequest,
	type WorkBriefResult,
} from "../durable/runner-brief.ts";
import { checkoutFromMirror, headCommit } from "../git.ts";
import { collectWorkResult } from "../jobs/work-artifact.ts";
import {
	closeControlSandbox,
	type ActiveBriefControl,
	type ConversationExecutor,
	type WithPreparedBriefMirror,
} from "./conversation-executor.ts";
import type { BriefSandbox, BriefSandboxProvider } from "./sandbox.ts";

export interface WorkBriefExecutorDeps {
	conversationExecutor: ConversationExecutor;
	workTools: Extension;
	sandboxProvider: BriefSandboxProvider | null;
	withPreparedBriefMirror: WithPreparedBriefMirror;
}

export async function executeWorkBrief(
	brief: WorkBriefRequest,
	control: ActiveBriefControl,
	deps: WorkBriefExecutorDeps,
): Promise<WorkBriefResult> {
	const refusal = defaultBranchRefusal(brief);
	if (refusal) return refusal;
	let baseSha = "";
	try {
		return await deps.withPreparedBriefMirror(
			brief,
			[brief.checkoutRef],
			control,
			async ({ repoDir, mirrorDir, remoteUrl }) => {
				await checkoutFromMirror({
					mirrorDir,
					dir: repoDir,
					fullName: brief.repo,
					ref: brief.checkoutRef,
					detached: false,
					localBranch: brief.localBranch,
					remoteUrl,
					signal: control.controller.signal,
				});

				baseSha = await headCommit(repoDir, control.controller.signal);

				let sandbox: BriefSandbox | null = null;
				if (deps.sandboxProvider) {
					sandbox = await deps.sandboxProvider.start({
						briefId: brief.briefId,
						repoDir,
						mode: "readwrite",
						signal: control.controller.signal,
					});
					control.sandbox = sandbox;
				}

				const run = await deps.conversationExecutor.run({
					briefId: brief.briefId,
					kind: "work",
					cwd: repoDir,
					prompt: brief.prompt,
					instructions: brief.instructions,
					model: brief.model,
					maxTurns: brief.maxTurns,
					timeoutMs: brief.timeoutMs,
					signal: control.controller.signal,
					extensions: [deps.workTools],
					sandbox,
					onConversation: (conversation) => {
						control.conversation = conversation;
					},
				});

				await closeControlSandbox(control);

				if (run.status !== "done") {
					return incompleteBriefResult(workBriefResult(brief.briefId, baseSha), run);
				}

				// Awaited: withPreparedBriefMirror's finally block deletes this brief's checkout.
				return await collectWorkResult({
					workspace: new RepoWorkspace({
						repoDir,
						fullName: brief.repo,
						remoteUrl,
						signal: control.controller.signal,
						getGitToken: async () => brief.gitToken,
					}),
					brief,
					baseSha,
					finalText: run.finalText,
					...(run.cacheMetrics ? { cacheMetrics: run.cacheMetrics } : {}),
				});
			},
		);
	} catch (error) {
		return caughtBriefResult(workBriefResult(brief.briefId, baseSha), {
			aborted: control.controller.signal.aborted,
			error,
			retryable: true,
		});
	}
}
