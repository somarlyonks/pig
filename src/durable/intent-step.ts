import type { Api, Model } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { parseIntent, resolveIntent, type ResolvedIntent } from "../agent/intent.ts";
import type { Logger } from "../logger.ts";
import type { JobRequest, WorkSource } from "../jobs/types.ts";
import { ModelResolutionError, resolveModel } from "./models.ts";

/** A mention whose intent has not been resolved yet. */
export type MentionIntent = Extract<JobRequest, { kind: "intent" }> & { source: WorkSource };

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
	return value === null || typeof value !== "object"
		? null
		: parseIntent(value as Record<string, unknown>, "");
}

export interface IntentResolution {
	request: JobRequest;
	/** Set when a model was consulted now; the caller persists it for retries. */
	resolved: ResolvedIntent | null;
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

	let model: Model<Api> | null = null;
	let detail = "";
	try {
		model = (
			await resolveModel(
				options.models,
				options.repoConfig.agent.model ?? options.fallbackModel,
				options.repoConfig.agent.thinking ?? options.fallbackThinking,
			)
		).model;
	} catch (error) {
		if (!(error instanceof ModelResolutionError)) throw error;
		detail = error.message;
	}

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
		{ models: options.models, now: options.now },
		{
			model,
			text: options.request.text,
			context: {
				repo: options.repo,
				source: {
					type: options.request.source.type,
					number: options.request.source.number,
					title: options.request.source.title,
				},
				author: options.request.actor,
				appSlug: options.appSlug,
			},
		},
	);
	return { request: intentToRequest(options.request, intent), resolved: intent };
}
