import type { Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	type Extension,
	type Harness,
	type ModelRef,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentRunOptions, AgentRunResult } from "../jobs/context.ts";
import type { Logger } from "../logger.ts";
import { JobDoc } from "./docs.ts";
import {
	describeTurnFailure,
	runConversationTurn,
} from "./conversation-run.ts";
import { errorMessage } from "../error-text.ts";

export interface DurableAgentConfig {
	harness: Harness;
	jobId: string;
	taskId: TaskId;
	attempt: number;
	model: ModelRef;
	thinking: ModelThinkingLevel | null;
	maxTurns: number;
	instructions: string;
	toolExtensions: { work: Extension; review: Extension };
	initConversation?: (tx: Tx, conversationId: ConversationId) => Promise<void>;
	logger: Logger;
}

async function conversationFor(
	config: DurableAgentConfig,
	options: AgentRunOptions,
	context: Context,
): Promise<Conversation> {
	const existing = await config.harness.snapshot(JobDoc, config.jobId, context);
	if (existing?.conversationId && existing.conversationAttempt === config.attempt) {
		const conversation = await config.harness.conversation(
			existing.conversationId as ConversationId,
			context,
		);
		if (conversation) return conversation;
	}
	const created = await config.harness.createConversation(
		{
			ownership: { kind: "task", taskId: config.taskId },
			agent: {
				model: config.model,
				...(config.thinking ? { thinkingLevel: config.thinking } : {}),
				cwd: options.cwd,
				extensions: [config.toolExtensions[options.tools]],
				instructions: config.instructions,
				maxTurns: config.maxTurns,
			},
			init: async (tx, conversationId) => {
				await config.initConversation?.(tx, conversationId);
				const doc = await tx.doc(JobDoc, config.jobId, null);
				doc.conversationId = conversationId;
				doc.conversationAttempt = config.attempt;
				doc.updatedAt = Date.now();
			},
		},
		context,
	);
	config.logger.debug("Created agent conversation", {
		conversationId: created.id,
		jobId: config.jobId,
		attempt: config.attempt,
	});
	return created;
}

export async function runDurableAgent(
	config: DurableAgentConfig,
	options: AgentRunOptions,
	context: Context,
): Promise<AgentRunResult> {
	let conversation: Conversation;
	try {
		conversation = await conversationFor(config, options, context);
	} catch (error) {
		return {
			status: "failed",
			finalText: "",
			error: `Could not prepare the Pi conversation: ${errorMessage(error)}`,
			retryable: true,
		};
	}

	options.onLog?.("Pi run started");
	const turn = await runConversationTurn({
		conversation,
		content: options.prompt,
		requestId: `job:${config.jobId}:${config.attempt}`,
		whenBusy: "reject",
		timeoutMs: options.timeoutMs,
		signal: options.signal,
		context,
		onTimeout: () => {
			config.logger.warn("Agent run timed out; aborting the conversation", {
				jobId: config.jobId,
				timeoutMs: options.timeoutMs,
			});
		},
	});
	if (turn.kind !== "done") {
		const failure = describeTurnFailure(turn, { who: "Pi", what: "this request" });
		return {
			status: failure.status,
			finalText: "",
			error: failure.error,
			retryable: failure.retryable,
			...(failure.reason ? { reason: failure.reason } : {}),
		};
	}

	options.onLog?.("Pi run finished");
	if (turn.cacheMetrics.requests > 0) {
		await config.harness
			.commit(async (tx) => {
				const doc = await tx.doc(JobDoc, config.jobId, null);
				doc.cacheMetrics = turn.cacheMetrics;
				doc.updatedAt = Date.now();
				return undefined;
			}, context)
			.catch((error) => {
				config.logger.debug("Could not persist prompt cache metrics", { error });
			});
	}
	return {
		status: "done",
		finalText: turn.finalText,
		error: null,
		retryable: false,
		...(turn.cacheMetrics.requests > 0 ? { cacheMetrics: turn.cacheMetrics } : {}),
	};
}
