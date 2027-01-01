import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ImageContent, ModelThinkingLevel, TextContent } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	defineTask,
	type Conversation,
	type ConversationId,
	type Extension,
	type Harness,
	type ModelRef,
	type NextTaskState,
	type RunningTask,
	type Task,
	type TaskId,
	type TaskRuntime,
	type Tx,
	type UserInput,
} from "@earendil-works/pi-durable";
import { readBoundedStream } from "../bounded-body.ts";
import { runConversationTurn } from "../durable/conversation-run.ts";
import { ModelResolutionError, resolveModel } from "../durable/model-resolution.ts";
import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import type { Logger } from "../logger.ts";
import {
	IlinkCoalesceSignal,
	IlinkPeerDoc,
	IlinkTurnDoc,
	patchIlinkTurnIndex,
	turnDocKey,
	type IlinkTurnIndexEntry,
	type IlinkTurnIndexPatch,
	type IlinkTurnMessage,
	type IlinkTurnStatus,
	type IlinkTurnValue,
} from "./docs.ts";
import type { IlinkMediaObject, IlinkMediaStore } from "./contracts.ts";
import { formatForWechat, splitForWechat, type IlinkMediaRef } from "./messages.ts";
import { IlinkDeliveryError, type IlinkSender } from "./sender.ts";
import { errorMessage } from "../error-text.ts";

export const ILINK_TURN_TASK_NAME = "ilink.turn";

export interface IlinkTurnInput {
	[key: string]: JsonValue;
	peerId: string;
	messageId: string;
	text: string;
	receivedAt: number;
	previousTaskId: number | null;
	media?: IlinkMediaRef[];
}

export type IlinkTurnCheckpoint =
	| { phase: "answer"; previousTaskId: number | null; attempt: number }
	| { phase: "deliver"; attempt: number };

export interface IlinkTurnResult {
	[key: string]: JsonValue;
	chunks: number;
}

export interface IlinkAgentSettings {
	modelSpec: string | null;
	thinking: string | null;
	instructions: string;
	extensions: readonly Extension[];
	maxTurns: number;
	timeoutMs: number;
}

export interface IlinkCrashHooks {
	afterChunkSentBeforeCommit?: (info: {
		taskId: number;
		chunkIndex: number;
		clientId: string;
	}) => void | Promise<void>;
}

export interface IlinkTurnDeps {
	harness: () => Harness;
	models: Models;
	sender: IlinkSender;
	media?: IlinkMediaStore;
	agent: IlinkAgentSettings;
	logger: Logger;
	maxAnswerAttempts: number;
	maxDeliveryAttempts: number;
	retryDelayMs: (attempt: number) => number;
	onStateChange?: () => void;
	crashHooks?: IlinkCrashHooks;
}

export type IlinkTurnTask = Task<IlinkTurnInput, IlinkTurnCheckpoint, IlinkTurnResult, object>;

type Running<P extends IlinkTurnCheckpoint["phase"]> = RunningTask<
	IlinkTurnInput,
	Extract<IlinkTurnCheckpoint, { phase: P }>,
	IlinkTurnResult
>;
type Runtime = TaskRuntime<IlinkTurnInput, IlinkTurnCheckpoint, IlinkTurnResult, object>;

export type ChatCommand = "new" | "help";

export const ILINK_HELP_TEXT = [
	"直接发消息即可和 PiG 对话，上下文会持续保留。",
	"/new 开始新的对话（清空上下文）",
	"/help 显示这条帮助",
].join("\n");

export function chatCommand(text: string): ChatCommand | null {
	const normalized = text.trim().toLowerCase();
	if (normalized === "/new" || normalized === "/reset" || normalized === "/新对话") return "new";
	if (normalized === "/help" || normalized === "/帮助") return "help";
	return null;
}

export function backoffForTurn(attempt: number): number {
	return Math.min(120_000, 5_000 * 2 ** Math.max(0, attempt - 1));
}

function cloneMediaRefs(media: readonly IlinkMediaRef[] | undefined): IlinkMediaRef[] | undefined {
	if (!media || media.length === 0) return undefined;
	return media.map((ref) => ({
		key: ref.key,
		kind: ref.kind,
		fileName: ref.fileName,
		contentType: ref.contentType,
		size: ref.size,
	}));
}

export function resolveBatchMessages(
	input: IlinkTurnInput,
	doc: IlinkTurnValue | null | undefined,
): IlinkTurnMessage[] {
	if (doc?.messages && doc.messages.length > 0) {
		return doc.messages.map((item) => {
			const media = cloneMediaRefs(item.media);
			return {
				messageId: item.messageId,
				text: item.text,
				receivedAt: item.receivedAt,
				...(media ? { media } : {}),
				...(item.mediaOnly ? { mediaOnly: true } : {}),
			};
		});
	}
	const media = cloneMediaRefs(input.media);
	return [
		{
			messageId: input.messageId,
			text: input.text,
			receivedAt: input.receivedAt,
			...(media ? { media } : {}),
		},
	];
}

export interface CombinedBatchInput {
	text: string;
	media: IlinkMediaRef[];
}

export function combineBatchMessages(messages: readonly IlinkTurnMessage[]): CombinedBatchInput {
	return {
		text: messages.map((message) => message.text).join("\n\n"),
		media: messages.flatMap((message) => message.media ?? []),
	};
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

export function buildIlinkTurnIndexEntry(
	taskId: number | TaskId,
	input: IlinkTurnInput,
	doc: IlinkTurnValue | null | undefined,
	statusOverride?: IlinkTurnStatus,
): IlinkTurnIndexEntry {
	const messages = resolveBatchMessages(input, doc);
	const combined = combineBatchMessages(messages);
	return {
		id: turnDocKey(taskId),
		peerId: input.peerId,
		messageId: input.messageId,
		messageCount: messages.length,
		text: combined.text.slice(0, 200),
		status: statusOverride ?? doc?.status ?? "queued",
		attempt: doc?.attempt ?? 1,
		chunks: doc?.chunks ?? 0,
		delivered: doc?.delivered ?? 0,
		error: doc?.error ?? null,
		cacheMetrics: doc?.cacheMetrics ?? null,
		receivedAt: input.receivedAt,
		updatedAt: doc?.updatedAt ?? 0,
	};
}

type TurnNextState = NextTaskState<IlinkTurnCheckpoint, IlinkTurnResult> | undefined;

async function commitTurnPatch(
	runtime: Runtime,
	context: Context,
	task: RunningTask<IlinkTurnInput, IlinkTurnCheckpoint, IlinkTurnResult>,
	options: {
		patch?: Omit<IlinkTurnIndexPatch, "updatedAt">;
		mutate?: (
			tx: Tx,
			doc: IlinkTurnValue,
			nowMs: number,
		) => Promise<void> | void;
		transition?: (nowMs: number) => TurnNextState;
	},
): Promise<void> {
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(IlinkTurnDoc, turnDocKey(task.id), null);
		const nowMs = runtime.now();
		if (options.patch) {
			const patch = options.patch;
			if (patch.status !== undefined) doc.status = patch.status;
			if (patch.attempt !== undefined) doc.attempt = patch.attempt;
			if (patch.chunks !== undefined) doc.chunks = patch.chunks;
			if (patch.delivered !== undefined) doc.delivered = patch.delivered;
			if (patch.error !== undefined) doc.error = patch.error;
			if (patch.cacheMetrics !== undefined) doc.cacheMetrics = patch.cacheMetrics;
		}
		if (options.mutate) {
			await options.mutate(tx, doc, nowMs);
		}
		doc.updatedAt = nowMs;
		await patchIlinkTurnIndex(
			tx,
			task.id,
			{ ...options.patch, updatedAt: nowMs },
			() => buildIlinkTurnIndexEntry(task.id, task.input, doc),
		);
		return options.transition?.(nowMs);
	}, context);
}

async function setTyping(
	deps: IlinkTurnDeps,
	peerId: string,
	contextToken: string | null,
	typing: boolean,
): Promise<void> {
	if (!contextToken) return;
	try {
		await deps.sender.setTyping({ peerId, contextToken, typing });
	} catch (error) {
		deps.logger.debug("Could not update the WeChat typing indicator", { error: errorMessage(error) });
	}
}

async function peerConversation(
	deps: IlinkTurnDeps,
	runtime: Runtime,
	peerId: string,
	model: { ref: ModelRef; thinking: ModelThinkingLevel | null },
	context: Context,
): Promise<Conversation> {
	const harness = deps.harness();
	const label = agentLabel(model.ref, model.thinking, deps.agent.instructions, deps.agent.extensions);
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

const MAX_INLINE_IMAGES = 4;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

function bytesToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
	}
	return btoa(binary);
}

async function readInlineImageBody(object: IlinkMediaObject): Promise<ArrayBuffer | null> {
	const { body, size } = object;
	if (size !== undefined && (size <= 0 || size > MAX_INLINE_IMAGE_BYTES)) {
		if (!(body instanceof ArrayBuffer)) {
			await body.cancel().catch(() => {});
		}
		return null;
	}
	if (body instanceof ArrayBuffer) {
		return body.byteLength > 0 && body.byteLength <= MAX_INLINE_IMAGE_BYTES ? body : null;
	}
	const result = await readBoundedStream(body, MAX_INLINE_IMAGE_BYTES, {
		declaredLength: size ?? null,
	});
	return result.ok && result.buffer.byteLength > 0 ? result.buffer : null;
}

export async function buildUserInput(
	deps: Pick<IlinkTurnDeps, "media" | "logger">,
	batch: CombinedBatchInput,
	supportsImage: boolean,
): Promise<UserInput> {
	if (!supportsImage || !deps.media || batch.media.length === 0) {
		return batch.text;
	}
	const mediaStore = deps.media;
	const imageRefs = batch.media.filter((ref) => ref.kind === "image");
	if (imageRefs.length === 0) {
		return batch.text;
	}
	const images: ImageContent[] = [];
	let cursor = 0;
	while (images.length < MAX_INLINE_IMAGES && cursor < imageRefs.length) {
		const needed = MAX_INLINE_IMAGES - images.length;
		const candidates = imageRefs.slice(cursor, cursor + needed);
		cursor += candidates.length;
		const results = await Promise.allSettled(
			candidates.map((ref) => Promise.resolve().then(() => mediaStore.get(ref.key))),
		);
		for (let index = 0; index < candidates.length; index += 1) {
			const ref = candidates[index];
			const result = results[index];
			if (!ref || !result) continue;
			if (result.status === "rejected") {
				deps.logger.warn("Could not read WeChat image from R2 for model input", {
					key: ref.key,
					error: errorMessage(result.reason),
				});
				continue;
			}
			const object = result.value;
			try {
				if (!object) continue;
				const body = await readInlineImageBody(object);
				if (!body) continue;
				images.push({
					type: "image",
					data: bytesToBase64(body),
					mimeType: object.contentType || ref.contentType || "image/jpeg",
				});
			} catch (error) {
				deps.logger.warn("Could not read WeChat image from R2 for model input", {
					key: ref.key,
					error: errorMessage(error),
				});
			}
		}
	}
	if (images.length === 0) return batch.text;
	const parts: (TextContent | ImageContent)[] = [{ type: "text", text: batch.text }, ...images];
	return parts;
}

interface TurnAnswer {
	text: string;
	cacheMetrics?: PromptCacheMetrics;
}

async function modelAnswer(
	deps: IlinkTurnDeps,
	task: Running<"answer">,
	batch: CombinedBatchInput,
	runtime: Runtime,
	context: Context,
): Promise<TurnAnswer | null> {
	const input = task.input;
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

async function produceAnswer(
	deps: IlinkTurnDeps,
	task: Running<"answer">,
	batch: CombinedBatchInput,
	runtime: Runtime,
	context: Context,
): Promise<TurnAnswer | null> {
	const command = chatCommand(batch.text);
	if (command === "help") return { text: ILINK_HELP_TEXT };
	if (command === "new") {
		const harness = deps.harness();
		const peer = await harness.snapshot(IlinkPeerDoc, task.input.peerId, context);
		if (peer?.conversationId !== null && peer?.conversationId !== undefined) {
			const conversation = await harness.conversation(peer.conversationId as ConversationId, context);
			await conversation?.reset(undefined, context);
		}
		return { text: "好的，已开始新的对话。" };
	}
	const peer = await deps.harness().snapshot(IlinkPeerDoc, task.input.peerId, context);
	const typingPromise = setTyping(deps, task.input.peerId, peer?.contextToken ?? null, true);
	try {
		return await modelAnswer(deps, task, batch, runtime, context);
	} finally {
		await typingPromise;
	}
}

async function answerPhase(
	deps: IlinkTurnDeps,
	task: Running<"answer">,
	runtime: Runtime,
	context: Context,
): Promise<void> {
	const state = task.state.checkpoint;
	if (state.previousTaskId !== null) {
		const previous = await runtime.getTask(state.previousTaskId as TaskId, context);
		if (previous && previous.state.status !== "terminal") {
			await runtime.commit(
				() => ({
					status: "waiting",
					on: [state.previousTaskId as TaskId],
					policy: "allSettled",
					checkpoint: { ...state, previousTaskId: null },
				}),
				context,
			);
			return;
		}
	}

	let claimedMessages: IlinkTurnMessage[] | null = null;
	let sleepUntil: number | null = null;
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(IlinkTurnDoc, turnDocKey(task.id), null);
		const nowMs = runtime.now();
		if (
			state.attempt === 1 &&
			doc.status === "queued" &&
			typeof doc.coalesceUntil === "number" &&
			doc.coalesceUntil > nowMs
		) {
			const seq = (doc.coalesceSeq ?? 0) + 1;
			doc.coalesceSeq = seq;
			sleepUntil = doc.coalesceUntil;
			doc.updatedAt = nowMs;
			await patchIlinkTurnIndex(
				tx,
				task.id,
				{ updatedAt: nowMs },
				() => buildIlinkTurnIndexEntry(task.id, task.input, doc),
			);
			return {
				status: "sleeping",
				until: doc.coalesceUntil,
				signals: [IlinkCoalesceSignal.key(`w:${seq}`)],
				checkpoint: { ...state, previousTaskId: null },
			};
		}
		const peer = await tx.doc(IlinkPeerDoc, task.input.peerId, null);
		if (peer.pendingTaskId === Number(task.id)) {
			peer.pendingTaskId = null;
		}
		doc.status = "answering";
		doc.attempt = state.attempt;
		doc.coalesceUntil = null;
		doc.updatedAt = nowMs;
		claimedMessages = resolveBatchMessages(task.input, doc);
		await patchIlinkTurnIndex(
			tx,
			task.id,
			{ status: "answering", attempt: state.attempt, updatedAt: nowMs },
			() => buildIlinkTurnIndexEntry(task.id, task.input, doc),
		);
		return undefined;
	}, context);
	if (sleepUntil !== null) {
		deps.onStateChange?.();
		return;
	}
	const batch = combineBatchMessages(claimedMessages ?? resolveBatchMessages(task.input, null));

	let answer: TurnAnswer | null;
	try {
		answer = await produceAnswer(deps, task, batch, runtime, context);
	} catch (error) {
		if (runtime.signal.aborted) return;
		const message = errorMessage(error);
		deps.logger.warn("WeChat turn could not produce an answer", {
			taskId: task.id,
			attempt: state.attempt,
			error: message,
		});
		if (state.attempt < deps.maxAnswerAttempts) {
			await commitTurnPatch(runtime, context, task, {
				patch: { error: message.slice(0, 2000) },
				transition: (nowMs) => ({
					status: "sleeping",
					until: nowMs + deps.retryDelayMs(state.attempt),
					checkpoint: { phase: "answer", previousTaskId: null, attempt: state.attempt + 1 },
				}),
			});
			deps.onStateChange?.();
			return;
		}
		answer = { text: "抱歉，PiG 处理这条消息时出错了，请稍后再试。" };
	}
	if (answer === null || runtime.signal.aborted) return;

	const finalAnswer = answer;
	await commitTurnPatch(runtime, context, task, {
		patch: {
			status: "delivering",
			attempt: 1,
			error: null,
			...(finalAnswer.cacheMetrics ? { cacheMetrics: finalAnswer.cacheMetrics } : {}),
		},
		mutate: (_tx, doc) => {
			doc.answer = finalAnswer.text;
		},
		transition: () => ({ status: "running", checkpoint: { phase: "deliver", attempt: 1 } }),
	});
}

async function failDelivery(
	deps: IlinkTurnDeps,
	task: Running<"deliver">,
	runtime: Runtime,
	context: Context,
	error: unknown,
): Promise<void> {
	const attempt = task.state.checkpoint.attempt;
	const message = errorMessage(error).slice(0, 2000);
	const retryable = error instanceof IlinkDeliveryError ? error.retryable : true;
	deps.logger.warn("WeChat reply delivery failed", {
		taskId: task.id,
		peerId: task.input.peerId,
		attempt,
		retryable,
		error: message,
	});
	if (retryable && attempt < deps.maxDeliveryAttempts) {
		await commitTurnPatch(runtime, context, task, {
			patch: { attempt: attempt + 1, error: message },
			transition: (nowMs) => ({
				status: "sleeping",
				until: nowMs + deps.retryDelayMs(attempt),
				checkpoint: { phase: "deliver", attempt: attempt + 1 },
			}),
		});
		deps.onStateChange?.();
		return;
	}
	await commitTurnPatch(runtime, context, task, {
		patch: { status: "failed", error: message },
		transition: () => ({ status: "terminal", outcome: { status: "failed", error: { message } } }),
	});
	deps.onStateChange?.();
}

async function deliverPhase(
	deps: IlinkTurnDeps,
	task: Running<"deliver">,
	runtime: Runtime,
	context: Context,
): Promise<void> {
	const harness = deps.harness();
	const doc = await harness.snapshot(IlinkTurnDoc, turnDocKey(task.id), context);
	const chunks = splitForWechat(formatForWechat(doc?.answer ?? ""));
	if (chunks.length === 0) chunks.push("（没有生成文字回复）");
	const peer = await harness.snapshot(IlinkPeerDoc, task.input.peerId, context);
	const contextToken = peer?.contextToken ?? null;
	try {
		if (!contextToken) {
			throw new IlinkDeliveryError("no WeChat context token is recorded for this user", false);
		}
		for (let index = doc?.delivered ?? 0; index < chunks.length; index += 1) {
			if (runtime.signal.aborted) return;
			const clientId = `pig-${task.id}-${index}`;
			await deps.sender.sendText({
				peerId: task.input.peerId,
				contextToken,
				text: chunks[index] ?? "",
				clientId,
			});
			await deps.crashHooks?.afterChunkSentBeforeCommit?.({
				taskId: Number(task.id),
				chunkIndex: index,
				clientId,
			});
			await commitTurnPatch(runtime, context, task, {
				patch: { delivered: index + 1, chunks: chunks.length },
			});
		}
	} catch (error) {
		if (runtime.signal.aborted) return;
		await failDelivery(deps, task, runtime, context, error);
		return;
	}
	await setTyping(deps, task.input.peerId, contextToken, false);
	await commitTurnPatch(runtime, context, task, {
		patch: { status: "delivered", chunks: chunks.length, error: null },
		transition: () => ({
			status: "terminal",
			outcome: { status: "completed", result: { chunks: chunks.length } },
		}),
	});
	deps.onStateChange?.();
}

async function abortTurn(
	deps: IlinkTurnDeps,
	runtime: Runtime,
	task: RunningTask<IlinkTurnInput, IlinkTurnCheckpoint, IlinkTurnResult>,
	context: Context,
): Promise<void> {
	await commitTurnPatch(runtime, context, task, {
		patch: { status: "cancelled", error: "Cancelled" },
		mutate: async (tx, doc) => {
			const peer = await tx.doc(IlinkPeerDoc, task.input.peerId, null);
			if (peer.pendingTaskId === Number(task.id)) {
				peer.pendingTaskId = null;
			}
			doc.coalesceUntil = null;
		},
		transition: () => ({ status: "terminal", outcome: { status: "aborted", reason: "cancelled" } }),
	});
	deps.onStateChange?.();
}

/**
 * One WeChat message, answered in the sender's continuing conversation. Turns
 * of one sender are chained so replies arrive in message order.
 */
export function createIlinkTurnTask(deps: IlinkTurnDeps): IlinkTurnTask {
	return defineTask<IlinkTurnInput, IlinkTurnCheckpoint, IlinkTurnResult>({
		name: ILINK_TURN_TASK_NAME,
		version: 1,
		initial: (input) => ({ phase: "answer", previousTaskId: input.previousTaskId, attempt: 1 }),
		phases: {
			answer: (task, runtime, context) => answerPhase(deps, task, runtime, context),
			deliver: (task, runtime, context) => deliverPhase(deps, task, runtime, context),
		},
		abort: (task, runtime, context) => abortTurn(deps, runtime, task, context),
	});
}
