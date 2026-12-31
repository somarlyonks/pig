import type { JsonValue } from "@earendil-works/chord/json";
import {
	defineTool,
	type ConversationId,
	type Extension,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { parseReviewRecord } from "../agent/contract.ts";
import { createReviewTools, textResult } from "../durable/tools.ts";
import { errorMessage } from "../error-text.ts";
import { diffScoped } from "../git.ts";
import { asRecord } from "../json.ts";
import type { SecretMasker } from "../secrets.ts";
import { RunnerReviewGitDoc, RunnerReviewSubmissionDoc } from "./docs.ts";
import type { BriefSandbox } from "./sandbox.ts";

const submitReviewSchema = {
	type: "object",
	properties: {
		summary: { type: "string", description: "2-4 sentence review summary." },
		verdict: {
			type: "string",
			enum: ["approve", "comment", "request_changes"],
			description: "Final review verdict.",
		},
		findings: {
			type: "array",
			description: "Verified inline findings mapped to lines in the PR diff.",
			items: {
				type: "object",
				properties: {
					path: { type: "string" },
					line: { type: "number" },
					side: { type: "string", enum: ["LEFT", "RIGHT"] },
					severity: { type: "string", enum: ["blocker", "issue", "nit"] },
					body: { type: "string" },
				},
				required: ["path", "line", "side", "severity", "body"],
				additionalProperties: false,
			},
		},
	},
	required: ["summary", "verdict", "findings"],
	additionalProperties: false,
} as const;

const sandboxBashSchema = {
	type: "object",
	properties: {
		command: { type: "string", description: "Shell command to execute inside the isolated microVM at /work." },
		timeout: { type: "number", description: "Optional timeout in seconds (default 120, max 600)." },
	},
	required: ["command"],
	additionalProperties: false,
} as const;

const gitDiffSchema = {
	type: "object",
	properties: {
		path: {
			type: "string",
			description: "Optional file or directory path relative to the repository root.",
		},
		commit: {
			type: "string",
			description: "Optional commit SHA to inspect its patch instead of the full PR range.",
		},
		statOnly: {
			type: "boolean",
			description: "When true, return only the --stat summary instead of full patch hunks.",
		},
		contextLines: {
			type: "number",
			description: "Unified diff context lines around each hunk (0-20, default 3).",
		},
		offset: {
			type: "number",
			description: "1-based starting line offset in the diff output (default 1).",
		},
		limit: {
			type: "number",
			description: "Maximum number of lines to return (1-1000, default 500).",
		},
	},
	additionalProperties: false,
} as const;

export function createSubmitReviewTool(): ReturnType<typeof defineTool> {
	return defineTool({
		name: "submit_review",
		description:
			"Submit the final structured code review (summary, verdict, findings). Works even when the repository checkout is mounted read-only.",
		parameters: submitReviewSchema,
		replay: "safe",
		execute: async (args, api, context) => {
			const parsed = parseReviewRecord(asRecord(args));
			if (!parsed) {
				return textResult(
					"Invalid review payload: provide summary (string), verdict (approve|comment|request_changes), and findings array with path, line (>0), side (LEFT|RIGHT), severity (blocker|issue|nit), and body.",
					true,
				);
			}
			await api.commit(async (tx) => {
				const doc = await tx.doc(RunnerReviewSubmissionDoc, api.conversationId);
				doc.review = JSON.parse(JSON.stringify(parsed)) as JsonValue;
				return undefined;
			}, context);
			return textResult(
				`Review submitted (${parsed.verdict}, ${parsed.findings.length} finding${parsed.findings.length === 1 ? "" : "s"}). You may now finish with a brief confirmation.`,
			);
		},
	});
}

export function createSandboxBashTool(
	lookupSandbox: (
		conversationId: ConversationId,
	) => { sandbox: BriefSandbox; signal: AbortSignal } | undefined,
): ReturnType<typeof defineTool> {
	return defineTool({
		name: "bash",
		description:
			"Run a shell command inside the isolated per-brief Linux microVM at /work (standard git, rg, jq, etc. are available). Combine related read-only checks into compound commands to finish faster.",
		parameters: sandboxBashSchema,
		replay: "unsafe",
		execute: async (args, api) => {
			const entry = lookupSandbox(api.conversationId);
			if (!entry) {
				return textResult("No active sandbox is attached to this brief.", true);
			}
			const { command, timeout } = args as { command: string; timeout?: number };
			const timeoutMs =
				typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
					? Math.round(timeout * 1000)
					: undefined;
			try {
				const result = await entry.sandbox.exec({
					command,
					...(timeoutMs !== undefined ? { timeoutMs } : {}),
					signal: entry.signal,
				});
				const suffix = result.truncated ? "\n…(output truncated)" : "";
				const body =
					result.exitCode === 0
						? `${result.output || "(no output)"}${suffix}`
						: `${result.output}${suffix}\n[exit code ${result.exitCode}]`;
				return {
					...textResult(body, result.exitCode !== 0),
					details: { exitCode: result.exitCode, truncated: result.truncated },
				};
			} catch (error) {
				return textResult(errorMessage(error), true);
			}
		},
	});
}

export function createGitDiffTool(): ReturnType<typeof defineTool> {
	return defineTool({
		name: "git_diff",
		description:
			"Read-only, shell-free Git diff against the local repository mirror (base...head or a specific commit). Call in parallel for multiple file paths instead of paginating the entire PR diff.",
		parameters: gitDiffSchema,
		replay: "safe",
		execute: async (args, api, context) => {
			const input = args as {
				path?: string;
				commit?: string;
				statOnly?: boolean;
				contextLines?: number;
				offset?: number;
				limit?: number;
			};
			const gitDoc = await api.snapshot(RunnerReviewGitDoc, api.conversationId, context);
			if (!gitDoc?.mirrorDir || !gitDoc.baseSha || !gitDoc.headSha) {
				return textResult("No review git context is available.", true);
			}
			try {
				const result = await diffScoped({
					cwd: gitDoc.mirrorDir,
					base: gitDoc.baseSha,
					head: gitDoc.headSha,
					...(input.path !== undefined ? { path: input.path } : {}),
					...(input.commit !== undefined ? { commit: input.commit } : {}),
					...(input.statOnly !== undefined ? { statOnly: input.statOnly } : {}),
					...(input.contextLines !== undefined ? { contextLines: input.contextLines } : {}),
					...(input.offset !== undefined ? { offset: input.offset } : {}),
					...(input.limit !== undefined ? { limit: input.limit } : {}),
				});
				if (!result.output) {
					return textResult("(no diff)");
				}
				const footer = result.truncated
					? result.totalLines !== undefined
						? `\n…(truncated; showing ${result.returnedLines} of ${result.totalLines} lines. Pass offset/limit or a narrower path.)`
						: `\n…(truncated; showing ${result.returnedLines} lines. Pass offset/limit or a narrower path.)`
					: "";
				return textResult(`${result.output}${footer}`);
			} catch (error) {
				return textResult(errorMessage(error), true);
			}
		},
	});
}

export function createRunnerReviewTools(
	secrets: SecretMasker,
	submitReview: ToolRegistration,
	sandboxBash?: ToolRegistration,
): Extension {
	return createReviewTools({
		name: sandboxBash ? "pig.runner-sandbox-review-tools" : "pig.runner-review-tools",
		secrets,
		allowWrite: !sandboxBash,
		extraTools: sandboxBash
			? [createGitDiffTool(), sandboxBash, submitReview]
			: [createGitDiffTool(), submitReview],
	});
}
