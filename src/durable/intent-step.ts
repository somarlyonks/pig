import type { Api, Model } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { classifyWithSubq, resolveGatewayDecisionEndpoint } from "../agent/decision.ts";
import {
	generateIntentReply,
	parseIntent,
	resolveIntent,
	type IntentContext,
	type ResolvedIntent,
} from "../agent/intent.ts";
import type { Logger } from "../logger.ts";
import type { JobRequest } from "../jobs/types.ts";
import type { ModelGatewayConfig } from "./model-gateway.ts";
import { ModelResolutionError, resolveModel } from "./models.ts";

/** A mention whose intent has not been resolved yet. */
export type MentionIntent = Extract<JobRequest, { kind: "intent" }>;

/** The coding backends PiG cannot run without an execution host. */
export const NEEDS_CODING_HOST = ["work", "review"] as const;

export function intentToRequest(base: MentionIntent, intent: ResolvedIntent): JobRequest {
	switch (intent.kind) {
		case "work":
			return {
				...base,
				kind: "work",
				target: base.source.type === "pull_request" ? "head" : "new",
				instructions: intent.instructions,
			};
		case "review": {
			const source = base.source;
			if (source.type !== "pull_request") {
				return {
					...base,
					kind: "control",
					action: "notice",
					message: "Reviews run on pull requests; comment on a PR to review it.",
				};
			}
			return {
				...base,
				kind: "review",
				auto: false,
				headSha: null,
				focus: intent.focus,
				source,
			};
		}
		case "cancel":
			return { ...base, kind: "control", action: "cancel", message: null };
		case "help":
			return { ...base, kind: "control", action: "help", message: null };
		case "reply":
			return { ...base, kind: "control", action: "notice", message: intent.text };
	}
}

export function intentFromCheckpoint(value: unknown): ResolvedIntent | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const record = value as Record<string, unknown>;
	const kind = typeof record["kind"] === "string" ? record["kind"].toLowerCase() : "";
	switch (kind) {
		case "work":
			return typeof record["instructions"] === "string" && record["instructions"].trim() !== ""
				? { kind: "work", instructions: record["instructions"].trim() }
				: null;
		case "review":
			return {
				kind: "review",
				focus:
					typeof record["focus"] === "string" && record["focus"].trim() !== ""
						? record["focus"].trim()
						: null,
			};
		case "cancel":
			return { kind: "cancel" };
		case "help":
			return { kind: "help" };
		case "reply":
			return typeof record["text"] === "string" && record["text"].trim() !== ""
				? { kind: "reply", text: record["text"].trim() }
				: null;
		default:
			return typeof record["intent"] === "string" ? parseIntent(record, "") : null;
	}
}

export interface IntentResolution {
	request: JobRequest;
	/** Set when a model was consulted now; the caller persists it for retries. */
	resolved: ResolvedIntent | null;
}

function buildIntentContext(options: {
	repo: string;
	appSlug: string;
	request: MentionIntent;
}): IntentContext {
	const reviewComment = options.request.trigger.reviewComment;
	return {
		repo: options.repo,
		source: {
			type: options.request.source.type,
			number: options.request.source.number,
			title: options.request.source.title,
		},
		author: options.request.actor,
		appSlug: options.appSlug,
		...(options.request.threadBody ? { threadBody: options.request.threadBody } : {}),
		...(reviewComment
			? { reviewComment: { path: reviewComment.path, line: reviewComment.line } }
			: {}),
	};
}

async function tryResolveChatModel(options: {
	models: Models;
	repoConfig: { agent: { model: string | null; thinking: string | null } };
	fallbackModel: string | null;
	fallbackThinking: string | null;
}): Promise<{ model: Model<Api> | null; detail: string }> {
	try {
		const resolved = await resolveModel(
			options.models,
			options.repoConfig.agent.model ?? options.fallbackModel,
			options.repoConfig.agent.thinking ?? options.fallbackThinking,
		);
		return { model: resolved.model, detail: "" };
	} catch (error) {
		if (!(error instanceof ModelResolutionError)) throw error;
		return { model: null, detail: error.message };
	}
}

function defaultReplyNotice(appSlug: string): string {
	return `I did not find a code change or review request in that. Try \`@${appSlug} help\`, \`@${appSlug} review\`, or \`@${appSlug} fix <what to change>\`.`;
}

/**
 * Turns a free-form mention into a concrete request. The decision is written to
 * the job by the caller, so a retry never asks the model twice. Asking a model
 * needs no execution host: it is one HTTPS call, which any host can make.
 */
export async function resolveIntentForJob(options: {
	models: Models;
	logger: Logger;
	repoConfig: { agent: { model: string | null; thinking: string | null } };
	fallbackModel: string | null;
	fallbackThinking: string | null;
	decisionModel?: string | undefined;
	modelGateway?: ModelGatewayConfig | null | undefined;
	decisionFetch?: typeof globalThis.fetch;
	signal?: AbortSignal;
	appSlug: string;
	repo: string;
	request: MentionIntent;
	checkpoint: unknown;
	now: () => number;
}): Promise<IntentResolution> {
	const cached = intentFromCheckpoint(options.checkpoint);
	if (cached) {
		return { request: intentToRequest(options.request, cached), resolved: null };
	}

	const context = buildIntentContext(options);
	const decisionEndpoint = resolveGatewayDecisionEndpoint(
		options.decisionModel,
		options.modelGateway ?? null,
		options.decisionFetch,
	);

	if (decisionEndpoint) {
		const decision = await classifyWithSubq(decisionEndpoint, {
			text: options.request.text,
			context,
			...(options.signal ? { signal: options.signal } : {}),
		});
		options.logger.info("Classified mention intent with decision model", {
			repo: options.repo,
			model: decisionEndpoint.model,
			intent: decision.kind,
			confidence: decision.confidence,
			needsCodeChange: decision.needsCodeChange,
		});

		let intent: ResolvedIntent;
		switch (decision.kind) {
			case "work":
				intent = { kind: "work", instructions: options.request.text.trim() };
				break;
			case "review":
				intent = { kind: "review", focus: options.request.text.trim() || null };
				break;
			case "cancel":
				intent = { kind: "cancel" };
				break;
			case "help":
				intent = { kind: "help" };
				break;
			case "reply": {
				const { model, detail } = await tryResolveChatModel(options);
				if (!model) {
					options.logger.debug("No chat model available to answer reply intent", {
						repo: options.repo,
						detail,
					});
					intent = { kind: "reply", text: defaultReplyNotice(options.appSlug) };
				} else {
					const replyText = await generateIntentReply(
						{
							models: options.models,
							now: options.now,
							...(options.signal ? { signal: options.signal } : {}),
						},
						{ model, text: options.request.text, context },
					);
					intent = {
						kind: "reply",
						text: replyText || defaultReplyNotice(options.appSlug),
					};
				}
				break;
			}
		}
		return { request: intentToRequest(options.request, intent), resolved: intent };
	}

	if (options.decisionModel) {
		options.logger.warn(
			"PIG_DECISION_MODEL is set without a matching PIG_MODEL_GATEWAY; falling back to chat-model intent classification",
			{ repo: options.repo, decisionModel: options.decisionModel },
		);
	}

	const { model, detail } = await tryResolveChatModel(options);
	if (!model) {
		options.logger.debug("No model for intent resolution", {
			repo: options.repo,
			detail,
		});
		const intent: ResolvedIntent = {
			kind: "reply",
			text: "I cannot read free-form requests here because no model is configured for this repository. Use an explicit command such as `@pig help`, or `@pig fix <what to change>`.",
		};
		return { request: intentToRequest(options.request, intent), resolved: intent };
	}

	const intent = await resolveIntent(
		{
			models: options.models,
			now: options.now,
			...(options.signal ? { signal: options.signal } : {}),
		},
		{
			model,
			text: options.request.text,
			context,
		},
	);
	return { request: intentToRequest(options.request, intent), resolved: intent };
}
