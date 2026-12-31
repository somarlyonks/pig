import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import type { DispatchPlanInput } from "../dispatch/plan.ts";
import { isRepositoryName, repoKey } from "../repositories.ts";
import { errorMessage } from "../error-text.ts";

/**
 * Direct bridge from `IlinkDurableObject` to `RepoDurableObject`. Inside
 * Cloudflare Workers this calls the repo DO stub directly with zero extra
 * network hops; `RepoDurableObject` remains the sole authority for GitHub
 * credentials, allowlists, and repository permissions.
 */
export interface IlinkGitHubBridge {
	readonly actor: string;
	listJobs(repo: string, limit: number): Promise<unknown>;
	dispatch(input: DispatchPlanInput): Promise<{ status: number; body: Record<string, unknown> }>;
}

function textResult(text: string, isError = false) {
	return {
		output: [{ type: "text" as const, text }],
		...(isError ? { isError: true } : {}),
	};
}

function validRepo(raw: unknown): string | null {
	return isRepositoryName(raw) ? repoKey(raw) : null;
}

function dispatchKeyFor(taskId: number, callId: string): string {
	const safeCall = callId.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 64);
	return `ilink:${taskId}:${safeCall}`;
}

export function createIlinkGitHubTools(bridge: IlinkGitHubBridge): Extension {
	const listJobsTool = defineTool({
		name: "github_list_jobs",
		description: "Inspect recent PiG durable jobs for a GitHub repository (owner/name).",
		parameters: {
			type: "object",
			properties: {
				repo: { type: "string", description: "GitHub repository in owner/name form." },
				limit: { type: "number", description: "Maximum number of recent jobs (1-20, default 10)." },
			},
			required: ["repo"],
			additionalProperties: false,
		},
		replay: "safe",
		async execute(params) {
			const input = params as { repo?: unknown; limit?: unknown };
			const repo = validRepo(input.repo);
			if (!repo) return textResult("repo must be in owner/name form.", true);
			const rawLimit = typeof input.limit === "number" ? Math.trunc(input.limit) : 10;
			const limit = Math.max(1, Math.min(20, Number.isFinite(rawLimit) ? rawLimit : 10));
			try {
				const jobs = await bridge.listJobs(repo, limit);
				return textResult(JSON.stringify(jobs));
			} catch (error) {
				return textResult(
					`Could not list jobs for ${repo}: ${errorMessage(error)}`,
					true,
				);
			}
		},
	});

	const dispatch = async (
		capability: "pig.work" | "pig.review" | "pig.cancel",
		dispatchParams: Record<string, unknown>,
		api: { taskId: unknown; callId: string; now: () => number },
	) => {
		const result = await bridge.dispatch({
			capability,
			dispatchKey: dispatchKeyFor(Number(api.taskId), api.callId),
			actor: bridge.actor,
			params: dispatchParams,
			notAfter: null,
			receivedAt: api.now(),
		});
		return textResult(JSON.stringify(result), result.status >= 400);
	};

	const dispatchWorkTool = defineTool({
		name: "github_dispatch_work",
		description:
			"Queue a durable coding job on a GitHub repository. Without an anchor PiG creates an issue and opens a PR from the default branch; with an issue or PR anchor, target selects new, head, or patch.",
		parameters: {
			type: "object",
			properties: {
				repo: { type: "string", description: "GitHub repository in owner/name form." },
				instructions: { type: "string", description: "Concrete instructions for the coding agent." },
				anchor: { type: "number", description: "Optional existing issue or PR number." },
				anchorType: {
					type: "string",
					enum: ["issue", "pull_request"],
					description: "Required when anchor is provided.",
				},
				target: {
					type: "string",
					enum: ["new", "head", "patch"],
					description: "Write target (default: new for issue/no anchor, head for PR).",
				},
				title: { type: "string", description: "Optional title when PiG creates an anchor issue." },
			},
			required: ["repo", "instructions"],
			additionalProperties: false,
		},
		replay: "safe",
		async execute(params, api) {
			const input = params as Record<string, unknown>;
			const repo = validRepo(input.repo);
			if (!repo) return textResult("repo must be in owner/name form.", true);
			const instructions =
				typeof input.instructions === "string" ? input.instructions.trim() : "";
			if (!instructions) return textResult("instructions are required.", true);
			const dispatchParams: Record<string, unknown> = { repo, instructions };
			if (typeof input.anchor === "number") dispatchParams.anchor = input.anchor;
			if (typeof input.anchorType === "string") dispatchParams.anchorType = input.anchorType;
			if (typeof input.target === "string") dispatchParams.target = input.target;
			if (typeof input.title === "string" && input.title.trim() !== "") {
				dispatchParams.title = input.title.trim();
			}
			return dispatch("pig.work", dispatchParams, api);
		},
	});

	const dispatchReviewTool = defineTool({
		name: "github_dispatch_review",
		description: "Queue a durable code review on an open GitHub pull request.",
		parameters: {
			type: "object",
			properties: {
				repo: { type: "string", description: "GitHub repository in owner/name form." },
				prNumber: { type: "number", description: "Pull request number." },
				focus: { type: "string", description: "Optional review focus or topic." },
			},
			required: ["repo", "prNumber"],
			additionalProperties: false,
		},
		replay: "safe",
		async execute(params, api) {
			const input = params as { repo?: unknown; prNumber?: unknown; focus?: unknown };
			const repo = validRepo(input.repo);
			if (!repo) return textResult("repo must be in owner/name form.", true);
			if (typeof input.prNumber !== "number" || !Number.isInteger(input.prNumber) || input.prNumber <= 0) {
				return textResult("prNumber must be a positive integer.", true);
			}
			const dispatchParams: Record<string, unknown> = {
				repo,
				anchor: input.prNumber,
				anchorType: "pull_request",
			};
			if (typeof input.focus === "string" && input.focus.trim() !== "") {
				dispatchParams.focus = input.focus.trim();
			}
			return dispatch("pig.review", dispatchParams, api);
		},
	});

	const cancelJobsTool = defineTool({
		name: "github_cancel_jobs",
		description:
			"Cancel queued or running PiG jobs on a GitHub repository, or only for a specific issue or pull request when anchor is provided.",
		parameters: {
			type: "object",
			properties: {
				repo: { type: "string", description: "GitHub repository in owner/name form." },
				anchor: {
					type: "number",
					description: "Optional issue or pull request number to scope cancellation to.",
				},
				anchorType: {
					type: "string",
					enum: ["issue", "pull_request"],
					description: "Required when anchor is provided.",
				},
			},
			required: ["repo"],
			additionalProperties: false,
		},
		replay: "safe",
		async execute(params, api) {
			const input = params as { repo?: unknown; anchor?: unknown; anchorType?: unknown };
			const repo = validRepo(input.repo);
			if (!repo) return textResult("repo must be in owner/name form.", true);
			const dispatchParams: Record<string, unknown> = { repo };
			if (input.anchor !== undefined && input.anchor !== null) {
				if (
					typeof input.anchor !== "number" ||
					!Number.isInteger(input.anchor) ||
					input.anchor <= 0
				) {
					return textResult("anchor must be a positive integer.", true);
				}
				dispatchParams.anchor = input.anchor;
			}
			if (input.anchorType !== undefined && input.anchorType !== null) {
				if (input.anchorType !== "issue" && input.anchorType !== "pull_request") {
					return textResult("anchorType must be issue or pull_request.", true);
				}
				if (dispatchParams.anchor === undefined) {
					return textResult("anchor is required when anchorType is provided.", true);
				}
				dispatchParams.anchorType = input.anchorType;
			} else if (dispatchParams.anchor !== undefined) {
				return textResult("anchorType is required when anchor is provided.", true);
			}
			return dispatch("pig.cancel", dispatchParams, api);
		},
	});

	return defineExtension({
		name: "pig.ilink-github-tools",
		tools: [listJobsTool, dispatchWorkTool, dispatchReviewTool, cancelJobsTool],
	});
}
