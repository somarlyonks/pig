import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	ConversationId,
	Harness,
	TaskId,
	TaskRecord,
	Tx,
} from "@earendil-works/pi-durable";
import type { Logger } from "../logger.ts";
import {
	canAppendToBatch,
	computeCoalesceUntil,
	formatTurnText,
	isAllowedPeer,
	isMediaOnlyMessage,
	type IlinkCoalescePolicy,
} from "./coalesce.ts";
import type {
	IlinkAdmissionResult,
	IlinkAllowedUsers,
	IlinkUpdateBatch,
} from "./contracts.ts";
import {
	ACCOUNT_DOC_KEY,
	IlinkAccountDoc,
	IlinkCoalesceSignal,
	IlinkMessageDoc,
	IlinkPeerDoc,
	IlinkTurnDoc,
	IlinkTurnIndexDoc,
	messageDocKey,
	patchIlinkTurnIndex,
	turnDocKey,
	upsertIlinkTurnIndex,
	type IlinkAccountValue,
	type IlinkTurnMessage,
} from "./docs.ts";
import type { IlinkInboundMessage } from "./messages.ts";
import {
	ILINK_TURN_TASK_NAME,
	buildIlinkTurnIndexEntry,
	chatCommand,
	combineBatchMessages,
	resolveBatchMessages,
	type IlinkTurnInput,
	type IlinkTurnTask,
} from "./turn-task.ts";

export interface IlinkAdmissionDeps {
	harness: Harness;
	rootId: ConversationId;
	turnTask: IlinkTurnTask;
	allowedUsers: IlinkAllowedUsers;
	mediaPublicUrl: string | null;
	coalescePolicy: IlinkCoalescePolicy;
	now: () => number;
	logger: Logger;
}

interface PlannedTurn {
	peerId: string;
	messages: IlinkTurnMessage[];
	coalesceUntil: number | null;
}

interface BatchAdmissionPlan {
	plannedTurns: PlannedTurn[];
	openPlannedByPeer: Map<string, PlannedTurn>;
	signalsToSend: Map<number, number>;
	markTurnIndexInitialized: boolean;
	admitted: number;
	duplicates: number;
	ignored: number;
	ignoredSenders: string[];
}

/**
 * Reads every existing pending task record for allowed peers before any
 * `tx.createTask()` write, since pi-durable transactions reject table reads
 * after table writes.
 */
async function prefetchPendingTasks(
	tx: Tx,
	messages: readonly IlinkInboundMessage[],
	allowedUsers: IlinkAllowedUsers,
	ownerUserId: string | null,
): Promise<Map<number, TaskRecord<unknown, unknown, unknown> | undefined>> {
	const existingPendingTasks = new Map<
		number,
		TaskRecord<unknown, unknown, unknown> | undefined
	>();
	const seenPeers = new Set<string>();
	for (const message of messages) {
		if (seenPeers.has(message.fromUserId)) continue;
		seenPeers.add(message.fromUserId);
		if (!isAllowedPeer(message.fromUserId, allowedUsers, ownerUserId)) {
			continue;
		}
		const peer = await tx.doc(IlinkPeerDoc, message.fromUserId, null);
		const pendingId = peer.pendingTaskId;
		if (
			pendingId !== null &&
			pendingId !== undefined &&
			!existingPendingTasks.has(pendingId)
		) {
			existingPendingTasks.set(pendingId, await tx.task(pendingId as TaskId));
		}
	}
	return existingPendingTasks;
}

/**
 * Phase 1: document-only admission and batching plan (no table writes yet, so
 * all `tx.signal()` calls can run before any `tx.createTask()` write).
 */
async function planBatchAdmission(
	tx: Tx,
	deps: IlinkAdmissionDeps,
	account: IlinkAccountValue,
	messages: readonly IlinkInboundMessage[],
	existingPendingTasks: ReadonlyMap<number, TaskRecord<unknown, unknown, unknown> | undefined>,
	at: number,
): Promise<BatchAdmissionPlan> {
	const { coalescePolicy } = deps;
	const plannedTurns: PlannedTurn[] = [];
	const openPlannedByPeer = new Map<string, PlannedTurn>();
	const signalsToSend = new Map<number, number>();
	let admitted = 0;
	let duplicates = 0;
	let ignored = 0;
	const ignoredSenders = new Set<string>();

	const queueSignal = (
		taskId: number,
		existingTask: TaskRecord<unknown, unknown, unknown> | undefined,
		seq: number | undefined,
	) => {
		if (
			!existingTask ||
			existingTask.state.status !== "sleeping" ||
			!seq ||
			seq <= 0 ||
			signalsToSend.has(taskId)
		) {
			return;
		}
		signalsToSend.set(taskId, seq);
	};

	for (const message of messages) {
		const record = await tx.doc(IlinkMessageDoc, messageDocKey(message.messageId), null);
		if (record.processed) {
			duplicates += 1;
			continue;
		}
		record.processed = true;
		record.at = at;
		if (!isAllowedPeer(message.fromUserId, deps.allowedUsers, account.ownerUserId)) {
			record.ignored = "sender not allowed";
			ignoredSenders.add(message.fromUserId);
			ignored += 1;
			continue;
		}
		const peer = await tx.doc(IlinkPeerDoc, message.fromUserId, null);
		if (message.contextToken && message.createdAt >= peer.contextAt) {
			peer.contextToken = message.contextToken;
			peer.contextAt = message.createdAt;
		}
		peer.lastMessageAt = message.createdAt;

		const formattedText = formatTurnText(message.text, message.media, deps.mediaPublicUrl);
		const mediaOnly = isMediaOnlyMessage(message);
		const entry: IlinkTurnMessage = {
			messageId: message.messageId,
			text: formattedText,
			receivedAt: message.createdAt,
			...(message.media && message.media.length > 0 ? { media: message.media } : {}),
			...(mediaOnly ? { mediaOnly: true } : {}),
		};
		const isCommand = chatCommand(formattedText) !== null;

		// First try to absorb into a turn already planned earlier in this same batch.
		const openPlanned = openPlannedByPeer.get(message.fromUserId);
		if (openPlanned) {
			if (
				!isCommand &&
				canAppendToBatch(
					openPlanned.messages,
					entry,
					coalescePolicy.maxBatchMessages,
					coalescePolicy.maxBatchTextChars,
				)
			) {
				openPlanned.messages.push(entry);
				openPlanned.coalesceUntil = computeCoalesceUntil(
					coalescePolicy,
					openPlanned.messages,
					at,
					at,
				);
				admitted += 1;
				continue;
			}
			openPlanned.coalesceUntil = null;
			openPlannedByPeer.delete(message.fromUserId);
		}

		// Otherwise try to absorb into an existing open queued turn from storage.
		const pendingId = peer.pendingTaskId;
		if (pendingId !== null && pendingId !== undefined) {
			const existingTask = existingPendingTasks.get(pendingId);
			const pendingTurn = await tx.doc(IlinkTurnDoc, turnDocKey(pendingId), null);
			const pendingInput = existingTask?.input as IlinkTurnInput | undefined;
			const isOpen =
				pendingTurn.status === "queued" &&
				existingTask !== undefined &&
				existingTask.state.status !== "terminal" &&
				!existingTask.abortRequested;
			if (isOpen && !isCommand && pendingInput) {
				const existingMessages = resolveBatchMessages(pendingInput, pendingTurn);
				if (
					canAppendToBatch(
						existingMessages,
						entry,
						coalescePolicy.maxBatchMessages,
						coalescePolicy.maxBatchTextChars,
					)
				) {
					const nextMessages = [...existingMessages, entry];
					const prevUntil = pendingTurn.coalesceUntil ?? null;
					pendingTurn.messages = nextMessages;
					const firstAt = pendingTurn.firstAdmittedAt ?? at;
					const nextUntil = computeCoalesceUntil(coalescePolicy, nextMessages, firstAt, at);
					if (nextUntil !== null) {
						pendingTurn.firstAdmittedAt = firstAt;
						pendingTurn.coalesceUntil = nextUntil;
						if (prevUntil !== null && nextUntil < prevUntil) {
							queueSignal(pendingId, existingTask, pendingTurn.coalesceSeq);
						}
					} else if (prevUntil !== null) {
						pendingTurn.coalesceUntil = null;
						queueSignal(pendingId, existingTask, pendingTurn.coalesceSeq);
					}
					pendingTurn.updatedAt = at;
					const combinedBatch = combineBatchMessages(nextMessages);
					await patchIlinkTurnIndex(
						tx,
						pendingId,
						{
							messageCount: nextMessages.length,
							text: combinedBatch.text.slice(0, 200),
							updatedAt: at,
						},
						() => buildIlinkTurnIndexEntry(pendingId, pendingInput, pendingTurn),
					);
					record.taskId = pendingId;
					admitted += 1;
					continue;
				}
			}
			if (isOpen) {
				const prevUntil = pendingTurn.coalesceUntil ?? null;
				pendingTurn.coalesceUntil = null;
				pendingTurn.updatedAt = at;
				await patchIlinkTurnIndex(tx, pendingId, { updatedAt: at });
				if (prevUntil !== null) {
					queueSignal(pendingId, existingTask, pendingTurn.coalesceSeq);
				}
			}
			peer.pendingTaskId = null;
		}

		const planned: PlannedTurn = {
			peerId: message.fromUserId,
			messages: [entry],
			coalesceUntil: isCommand ? null : computeCoalesceUntil(coalescePolicy, [entry], at, at),
		};
		plannedTurns.push(planned);
		if (!isCommand) {
			openPlannedByPeer.set(message.fromUserId, planned);
		}
		admitted += 1;
	}

	let markTurnIndexInitialized = false;
	if (plannedTurns.length > 0) {
		const turnIndex = await tx.doc(IlinkTurnIndexDoc);
		if (!turnIndex.initialized) {
			const existingTurns = await tx.scanTasks(
				{ kind: ILINK_TURN_TASK_NAME, order: "descending" },
				1,
			);
			markTurnIndexInitialized = existingTurns.items.length === 0;
		}
	}

	return {
		plannedTurns,
		openPlannedByPeer,
		signalsToSend,
		markTurnIndexInitialized,
		admitted,
		duplicates,
		ignored,
		ignoredSenders: [...ignoredSenders],
	};
}

/**
 * Phase 2: deliver every wake signal concurrently before any `tx.createTask()` write.
 * Launching all `tx.signal()` calls together ensures none observes `#hasTableWrite = true`.
 */
async function dispatchCoalesceSignals(
	tx: Tx,
	signalsToSend: ReadonlyMap<number, number>,
): Promise<void> {
	if (signalsToSend.size === 0) return;
	await Promise.all(
		[...signalsToSend.entries()].map(([taskId, seq]) =>
			tx.signal(taskId as TaskId, IlinkCoalesceSignal, `w:${seq}`, true),
		),
	);
}

/**
 * Phase 3: create tasks for newly planned turns, link message records, and
 * compare-and-swap the account cursor.
 */
async function commitPlannedTurnsAndCursor(
	tx: Tx,
	deps: IlinkAdmissionDeps,
	account: IlinkAccountValue,
	batch: IlinkUpdateBatch,
	plan: BatchAdmissionPlan,
	at: number,
): Promise<IlinkAdmissionResult> {
	let markTurnIndexInitialized = plan.markTurnIndexInitialized;
	for (const planned of plan.plannedTurns) {
		const first = planned.messages[0]!;
		const peer = await tx.doc(IlinkPeerDoc, planned.peerId, null);
		const input: IlinkTurnInput = {
			peerId: planned.peerId,
			messageId: first.messageId,
			text: first.text,
			receivedAt: first.receivedAt,
			previousTaskId: peer.tailTaskId,
			...(first.media && first.media.length > 0 ? { media: first.media } : {}),
		};
		const taskId = await tx.createTask(deps.turnTask, input, {
			ownership: { kind: "conversation" },
			conversationId: deps.rootId,
		});
		peer.tailTaskId = taskId;
		peer.pendingTaskId = plan.openPlannedByPeer.get(planned.peerId) === planned ? taskId : null;
		peer.turns += 1;
		const turn = await tx.doc(IlinkTurnDoc, turnDocKey(taskId), null);
		turn.status = "queued";
		turn.messages = planned.messages;
		turn.firstAdmittedAt = at;
		turn.coalesceUntil = planned.coalesceUntil;
		turn.updatedAt = at;
		await upsertIlinkTurnIndex(
			tx,
			buildIlinkTurnIndexEntry(taskId, input, turn),
			{ markInitialized: markTurnIndexInitialized },
		);
		markTurnIndexInitialized = false;
		for (const item of planned.messages) {
			const record = await tx.doc(IlinkMessageDoc, messageDocKey(item.messageId), null);
			record.taskId = taskId;
		}
	}
	const cursorAccepted = batch.cursor === account.cursor;
	if (cursorAccepted) {
		account.cursor = batch.nextCursor;
		account.cursorAt = at;
	}
	return {
		admitted: plan.admitted,
		duplicates: plan.duplicates,
		ignored: plan.ignored,
		cursorAccepted,
		cursor: account.cursor,
	};
}

export async function admitIlinkUpdates(
	deps: IlinkAdmissionDeps,
	batch: IlinkUpdateBatch,
): Promise<IlinkAdmissionResult> {
	const at = deps.now();
	const result = await deps.harness.commit(async (tx) => {
		const account = await tx.doc(IlinkAccountDoc, ACCOUNT_DOC_KEY, null);
		const existingPendingTasks = await prefetchPendingTasks(
			tx,
			batch.messages,
			deps.allowedUsers,
			account.ownerUserId,
		);
		const plan = await planBatchAdmission(tx, deps, account, batch.messages, existingPendingTasks, at);
		await dispatchCoalesceSignals(tx, plan.signalsToSend);
		const admission = await commitPlannedTurnsAndCursor(tx, deps, account, batch, plan, at);
		return {
			admission,
			ignoredSenders: plan.ignoredSenders,
		};
	}, BACKGROUND_CONTEXT);
	const admission: IlinkAdmissionResult = result.admission;
	deps.logger.info("iLink updates admitted", { ...admission });
	if (result.ignoredSenders.length > 0) {
		deps.logger.warn("Ignored WeChat messages from senders outside the allowlist", {
			senders: result.ignoredSenders,
		});
	}
	return admission;
}
