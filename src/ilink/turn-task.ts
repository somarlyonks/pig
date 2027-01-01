import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	defineTask,
	type NextTaskState,
	type RunningTask,
	type Task,
	type TaskId,
	type TaskRuntime,
	type Tx,
} from "@earendil-works/pi-durable";
import { errorMessage } from "../error-text.ts";
import {
	IlinkCoalesceSignal,
	IlinkPeerDoc,
	IlinkTurnDoc,
	patchIlinkTurnIndex,
	turnDocKey,
	type IlinkTurnIndexPatch,
	type IlinkTurnMessage,
	type IlinkTurnValue,
} from "./docs.ts";
import { formatForWechat, splitForWechat } from "./messages.ts";
import { IlinkDeliveryError } from "./sender.ts";
import { produceAnswer, setTyping, type IlinkAgentSettings, type IlinkAnswerDeps, type TurnAnswer } from "./turn-answer.ts";
import {
	ILINK_TURN_TASK_NAME,
	buildIlinkTurnIndexEntry,
	combineBatchMessages,
	resolveBatchMessages,
	type IlinkTurnInput,
} from "./turn-helpers.ts";

export { buildUserInput } from "./media-input.ts";
export { type IlinkAgentSettings } from "./turn-answer.ts";
export { ILINK_HELP_TEXT } from "./turn-helpers.ts";

export type IlinkTurnCheckpoint =
	| { phase: "answer"; previousTaskId: number | null; attempt: number }
	| { phase: "deliver"; attempt: number };

export interface IlinkTurnResult {
	[key: string]: JsonValue;
	chunks: number;
}

export interface IlinkCrashHooks {
	afterChunkSentBeforeCommit?: (info: { taskId: number; chunkIndex: number; clientId: string }) => void | Promise<void>;
}

export interface IlinkTurnDeps extends IlinkAnswerDeps {
	maxAnswerAttempts: number;
	maxDeliveryAttempts: number;
	retryDelayMs: (attempt: number) => number;
	onStateChange?: () => void;
	crashHooks?: IlinkCrashHooks;
}

export type IlinkTurnTask = Task<IlinkTurnInput, IlinkTurnCheckpoint, IlinkTurnResult, object>;

type Running<P extends IlinkTurnCheckpoint["phase"]> = RunningTask<IlinkTurnInput, Extract<IlinkTurnCheckpoint, { phase: P }>, IlinkTurnResult>;
type Runtime = TaskRuntime<IlinkTurnInput, IlinkTurnCheckpoint, IlinkTurnResult, object>;
type TurnNextState = NextTaskState<IlinkTurnCheckpoint, IlinkTurnResult> | undefined;

async function commitTurnPatch(
	runtime: Runtime,
	context: Context,
	task: RunningTask<IlinkTurnInput, IlinkTurnCheckpoint, IlinkTurnResult>,
	options: {
		patch?: Omit<IlinkTurnIndexPatch, "updatedAt">;
		mutate?: (tx: Tx, doc: IlinkTurnValue, nowMs: number) => Promise<void> | void;
		transition?: (nowMs: number) => TurnNextState;
	},
): Promise<void> {
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(IlinkTurnDoc, turnDocKey(task.id), null);
		const nowMs = runtime.now();
		if (options.patch) {
			const { status, attempt, chunks, delivered, error, cacheMetrics } = options.patch;
			if (status !== undefined) doc.status = status;
			if (attempt !== undefined) doc.attempt = attempt;
			if (chunks !== undefined) doc.chunks = chunks;
			if (delivered !== undefined) doc.delivered = delivered;
			if (error !== undefined) doc.error = error;
			if (cacheMetrics !== undefined) doc.cacheMetrics = cacheMetrics;
		}
		if (options.mutate) await options.mutate(tx, doc, nowMs);
		doc.updatedAt = nowMs;
		await patchIlinkTurnIndex(tx, task.id, { ...options.patch, updatedAt: nowMs }, () =>
			buildIlinkTurnIndexEntry(task.id, task.input, doc),
		);
		return options.transition?.(nowMs);
	}, context);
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
			await runtime.commit(() => ({
				status: "waiting",
				on: [state.previousTaskId as TaskId],
				policy: "allSettled",
				checkpoint: { ...state, previousTaskId: null },
			}), context);
			return;
		}
	}

	let claimedMessages: IlinkTurnMessage[] | null = null;
	let sleepUntil: number | null = null;
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(IlinkTurnDoc, turnDocKey(task.id), null);
		const nowMs = runtime.now();
		if (state.attempt === 1 && doc.status === "queued" && typeof doc.coalesceUntil === "number" && doc.coalesceUntil > nowMs) {
			const seq = (doc.coalesceSeq ?? 0) + 1;
			doc.coalesceSeq = seq;
			sleepUntil = doc.coalesceUntil;
			doc.updatedAt = nowMs;
			await patchIlinkTurnIndex(tx, task.id, { updatedAt: nowMs }, () => buildIlinkTurnIndexEntry(task.id, task.input, doc));
			return {
				status: "sleeping",
				until: doc.coalesceUntil,
				signals: [IlinkCoalesceSignal.key(`w:${seq}`)],
				checkpoint: { ...state, previousTaskId: null },
			};
		}
		const peer = await tx.doc(IlinkPeerDoc, task.input.peerId, null);
		if (peer.pendingTaskId === Number(task.id)) peer.pendingTaskId = null;
		doc.status = "answering";
		doc.attempt = state.attempt;
		doc.coalesceUntil = null;
		doc.updatedAt = nowMs;
		claimedMessages = resolveBatchMessages(task.input, doc);
		await patchIlinkTurnIndex(tx, task.id, { status: "answering", attempt: state.attempt, updatedAt: nowMs }, () =>
			buildIlinkTurnIndexEntry(task.id, task.input, doc),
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
		answer = await produceAnswer(deps, task.input, batch, runtime, context);
	} catch (error) {
		if (runtime.signal.aborted) return;
		const message = errorMessage(error);
		deps.logger.warn("WeChat turn could not produce an answer", { taskId: task.id, attempt: state.attempt, error: message });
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
	deps.logger.warn("WeChat reply delivery failed", { taskId: task.id, peerId: task.input.peerId, attempt, retryable, error: message });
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
			await deps.sender.sendText({ peerId: task.input.peerId, contextToken, text: chunks[index] ?? "", clientId });
			await deps.crashHooks?.afterChunkSentBeforeCommit?.({ taskId: Number(task.id), chunkIndex: index, clientId });
			await commitTurnPatch(runtime, context, task, { patch: { delivered: index + 1, chunks: chunks.length } });
		}
	} catch (error) {
		if (runtime.signal.aborted) return;
		await failDelivery(deps, task, runtime, context, error);
		return;
	}
	await setTyping(deps, task.input.peerId, contextToken, false);
	await commitTurnPatch(runtime, context, task, {
		patch: { status: "delivered", chunks: chunks.length, error: null },
		transition: () => ({ status: "terminal", outcome: { status: "completed", result: { chunks: chunks.length } } }),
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
			if (peer.pendingTaskId === Number(task.id)) peer.pendingTaskId = null;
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
