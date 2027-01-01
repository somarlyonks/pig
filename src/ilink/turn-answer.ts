import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import type {
	Conversation,
	ConversationId,
	Extension,
	Harness,
	ModelRef,
	Tx,
} from "@earendil-works/pi-durable";
import { runConversationTurn } from "../durable/conversation-run.ts";
import { ModelResolutionError, resolveModel } from "../durable/model-resolution.ts";
import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import { errorMessage } from "../error-text.ts";
import type { Logger } from "../logger.ts";
import type { IlinkMediaStore } from "./contracts.ts";
import { IlinkPeerDoc } from "./docs.ts";
import { buildUserInput } from "./media-input.ts";
import type { IlinkSender } from "./sender.ts";
import {
	ILINK_HELP_TEXT,
	chatCommand,
	type CombinedBatchInput,
	type IlinkTurnInput,
} from "./turn-helpers.ts";

export interface IlinkAgentSettings {
	modelSpec: string | null;
	thinking: string | null;
	instructions: string;
	extensions: readonly Extension[];
	maxTurns: number;
	timeoutMs: number;
}

export interface IlinkAnswerDeps {
	harness: () => Harness;
	models: Models;
	sender: IlinkSender;
	media?: IlinkMediaStore;
	agent: IlinkAgentSettings;
	logger: Logger;
}

export interface IlinkAnswerRuntime {
	readonly signal: AbortSignal;
	commit(fn: (tx: Tx) => Promise<undefined> | undefined, context?: Context): Promise<void>;
}

export interface TurnAnswer {
	text: string;
	cacheMetrics?: PromptCacheMetrics;
}

function hashText(text: string): string {
	let hash = 5381;
	for (let index = 0; index < text.length; index += 1) {
		hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0;
	}
	return (hash >>> 0).toString(36);
}

function agentLabel(
	ref: ModelRef,
	thinking: ModelThinkingLevel | null,
	instructions: string,
	extensions: readonly Extension[],
): string {
	const extNames = extensions.map((ext) => ext.name).join(",");
	return `${ref.provider}/${ref.modelId}|${thinking ?? ""}|${hashText(instructions)}|${extNames}`;
}

export async function setTyping(
	deps: Pick<IlinkAnswerDeps, "sender" | "logger">,
	peerId: string,
	contextToken: string | null,
	typing: boolean,
): Promise<void> {
	if (!contextToken) return;
	try {
		await deps.sender.setTyping({ peerId, contextToken, typing });
	} catch (error) {
		deps.logger.debug("Could not update the WeChat typing indicator", {
			error: errorMessage(error),
		});
	}
}

async function peerConversation(
	deps: IlinkAnswerDeps,
	runtime: IlinkAnswerRuntime,
	peerId: string,
	model: { ref: ModelRef; thinking: ModelThinkingLevel | null },
	context: Context,
): Promise<Conversation> {
	const harness = deps.harness();
	const label = agentLabel(
		model.ref,
		model.thinking,
		deps.agent.instructions,
		deps.agent.extensions,
	);
	const peer = await harness.snapshot(IlinkPeerDoc, peerId, context);
	if (peer?.conversationId !== null && peer?.conversationId !== undefined) {
		const existing = await harness.conversation(peer.conversationId as ConversationId, context);
		if (existing) {
			if (peer.modelLabel !== label) {
				await existing.configure(
					{
						model: model.ref,
						thinkingLevel: model.thinking,
						extensions: deps.agent.extensions,
						instructions: deps.agent.instructions,
						maxTurns: deps.agent.maxTurns,
					},
					context,
				);
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(IlinkPeerDoc, peerId, null);
					doc.modelLabel = label;
					return undefined;
				}, context);
			}
			return existing;
		}
	}
	return harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: {
				model: model.ref,
				...(model.thinking ? { thinkingLevel: model.thinking } : {}),
				extensions: deps.agent.extensions,
				instructions: deps.agent.instructions,
				maxTurns: deps.agent.maxTurns,
			},
			init: async (tx, conversationId) => {
				const doc = await tx.doc(IlinkPeerDoc, peerId, null);
				doc.conversationId = conversationId;
				doc.modelLabel = label;
			},
		},
		context,
	);
}

async function modelAnswer(
	deps: IlinkAnswerDeps,
	input: IlinkTurnInput,
	batch: CombinedBatchInput,
	runtime: IlinkAnswerRuntime,
	context: Context,
): Promise<TurnAnswer | null> {
	let model: { ref: ModelRef; thinking: ModelThinkingLevel | null; supportsImage: boolean };
	try {
		const resolved = await resolveModel(deps.models, deps.agent.modelSpec, deps.agent.thinking);
		model = {
			ref: resolved.ref,
			thinking: resolved.thinking,
			supportsImage: resolved.model.input.includes("image"),
		};
	} catch (error) {
		if (error instanceof ModelResolutionError) {
			deps.logger.error("No model is available for WeChat replies", { error: error.message });
			return { text: "PiG 暂时无法回复：没有可用的模型，请联系管理员配置。" };
		}
		throw error;
	}
	const conversation = await peerConversation(deps, runtime, input.peerId, model, context);
	const beforePage = await conversation.entries({}, 1, undefined, context);
	const beforeEntryId = beforePage.items[0]?.id ?? 0;
	const content = await buildUserInput(deps, batch, model.supportsImage);
	const turn = await runConversationTurn({
		conversation,
		content,
		requestId: `ilink:${input.messageId}`,
		whenBusy: "followUp",
		timeoutMs: deps.agent.timeoutMs,
		signal: runtime.signal,
		context,
		limit: 100,
		sinceEntryId: beforeEntryId,
		onTimeout: () =>
			deps.logger.debug("WeChat conversation run timed out; aborting it", {
				peerId: input.peerId,
			}),
	});
	if (turn.kind === "aborted") return null;
	if (turn.kind === "timeout") {
		return { text: "这次思考太久了，已经停止。可以换个说法再试一次。" };
	}
	if (turn.kind === "error") {
		// A harness failure is retryable at the task level, so surface it instead of
		// answering as if the model had nothing to say.
		throw turn.error;
	}
	if (turn.kind === "unanswered") {
		deps.logger.warn("WeChat conversation run did not answer", {
			peerId: input.peerId,
			reason: turn.reason,
		});
		return { text: "抱歉，这次没能生成回复，请稍后再试。" };
	}
	return {
		text: turn.finalText || "（没有生成文字回复）",
		...(turn.cacheMetrics.requests > 0 ? { cacheMetrics: turn.cacheMetrics } : {}),
	};
}

export async function produceAnswer(
	deps: IlinkAnswerDeps,
	input: IlinkTurnInput,
	batch: CombinedBatchInput,
	runtime: IlinkAnswerRuntime,
	context: Context,
): Promise<TurnAnswer | null> {
	const command = chatCommand(batch.text);
	if (command === "help") return { text: ILINK_HELP_TEXT };
	if (command === "new") {
		const harness = deps.harness();
		const peer = await harness.snapshot(IlinkPeerDoc, input.peerId, context);
		if (peer?.conversationId !== null && peer?.conversationId !== undefined) {
			const conversation = await harness.conversation(peer.conversationId as ConversationId, context);
			await conversation?.reset(undefined, context);
		}
		return { text: "好的，已开始新的对话。" };
	}
	const peer = await deps.harness().snapshot(IlinkPeerDoc, input.peerId, context);
	const typingPromise = setTyping(deps, input.peerId, peer?.contextToken ?? null, true);
	try {
		return await modelAnswer(deps, input, batch, runtime, context);
	} finally {
		await typingPromise;
	}
}
