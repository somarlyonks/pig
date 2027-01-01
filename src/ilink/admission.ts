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
	computeCoalesceUntil,
	evaluateCoalesceTransition,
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
	type IlinkMessageValue,
	type IlinkPeerValue,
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
} from "./turn-helpers.ts";
import type { IlinkTurnTask } from "./turn-task.ts";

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

type MessageAdmissionStatus =
	| { kind: "duplicate" }
	| { kind: "ignored" }
	| { kind: "admitted"; record: IlinkMessageValue };

function queueCoalesceSignal(
	signalsToSend: Map<number, number>,
	taskId: number,
	existingTask: TaskRecord<unknown, unknown, unknown> | undefined,
	seq: number | undefined,
): void {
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
}

async function admitMessageRecord(
	tx: Tx,
	message: IlinkInboundMessage,
	allowedUsers: IlinkAllowedUsers,
	ownerUserId: string | null,
	at: number,
): Promise<MessageAdmissionStatus> {
	const record = await tx.doc(IlinkMessageDoc, messageDocKey(message.messageId), null);
	if (record.processed) return { kind: "duplicate" };
	record.processed = true;
	record.at = at;
	if (!isAllowedPeer(message.fromUserId, allowedUsers, ownerUserId)) {
		record.ignored = "sender not allowed";
		return { kind: "ignored" };
	}
	return { kind: "admitted", record };
}

async function updatePeerContext(tx: Tx, message: IlinkInboundMessage): Promise<IlinkPeerValue> {
	const peer = await tx.doc(IlinkPeerDoc, message.fromUserId, null);
	if (message.contextToken && message.createdAt >= peer.contextAt) {
		peer.contextToken = message.contextToken;
		peer.contextAt = message.createdAt;
	}
	peer.lastMessageAt = message.createdAt;
	return peer;
}

function buildTurnMessageEntry(
	message: IlinkInboundMessage,
	mediaPublicUrl: string | null,
): { entry: IlinkTurnMessage; isCommand: boolean } {
	const formattedText = formatTurnText(message.text, message.media, mediaPublicUrl);
	const mediaOnly = isMediaOnlyMessage(message);
	const entry: IlinkTurnMessage = {
		messageId: message.messageId,
		text: formattedText,
		receivedAt: message.createdAt,
		...(message.media && message.media.length > 0 ? { media: message.media } : {}),
		...(mediaOnly ? { mediaOnly: true } : {}),
	};
	return { entry, isCommand: chatCommand(formattedText) !== null };
}

function tryCoalesceIntoOpenPlanned(
	openPlannedByPeer: Map<string, PlannedTurn>,
	peerId: string,
	entry: IlinkTurnMessage,
	isCommand: boolean,
	policy: IlinkCoalescePolicy,
	at: number,
): boolean {
	const openPlanned = openPlannedByPeer.get(peerId);
	if (!openPlanned) return false;
	const transition = evaluateCoalesceTransition({
		policy,
		existingMessages: openPlanned.messages,
		nextMessage: entry,
		isCommand,
		prevCoalesceUntil: openPlanned.coalesceUntil,
		firstAdmittedAt: at,
		nowMs: at,
	});
	if (transition.kind === "append") {
		openPlanned.messages = transition.messages;
		openPlanned.coalesceUntil = transition.coalesceUntil;
		return true;
	}
	openPlanned.coalesceUntil = null;
	openPlannedByPeer.delete(peerId);
	return false;
}

async function tryCoalesceIntoPendingTurn(
	tx: Tx,
	peer: IlinkPeerValue,
	record: IlinkMessageValue,
	entry: IlinkTurnMessage,
	isCommand: boolean,
	existingPendingTasks: ReadonlyMap<number, TaskRecord<unknown, unknown, unknown> | undefined>,
	signalsToSend: Map<number, number>,
	policy: IlinkCoalescePolicy,
	at: number,
): Promise<boolean> {
	const pendingId = peer.pendingTaskId;
	if (pendingId === null || pendingId === undefined) return false;
	const existingTask = existingPendingTasks.get(pendingId);
	const pendingTurn = await tx.doc(IlinkTurnDoc, turnDocKey(pendingId), null);
	const isOpen =
		pendingTurn.status === "queued" &&
		existingTask !== undefined &&
		existingTask.state.status !== "terminal" &&
		!existingTask.abortRequested;
	if (!isOpen) {
		peer.pendingTaskId = null;
		return false;
	}
	const pendingInput = existingTask.input as IlinkTurnInput | undefined;
	const firstAt = pendingTurn.firstAdmittedAt ?? at;
	const transition = pendingInput
		? evaluateCoalesceTransition({
				policy,
				existingMessages: resolveBatchMessages(pendingInput, pendingTurn),
				nextMessage: entry,
				isCommand,
				prevCoalesceUntil: pendingTurn.coalesceUntil ?? null,
				firstAdmittedAt: firstAt,
				nowMs: at,
			})
		: {
				kind: "seal" as const,
				coalesceUntil: null,
				shouldWake: (pendingTurn.coalesceUntil ?? null) !== null,
			};
	if (transition.kind === "append" && pendingInput) {
		pendingTurn.messages = transition.messages;
		if (transition.coalesceUntil !== null) {
			pendingTurn.firstAdmittedAt = firstAt;
		}
		pendingTurn.coalesceUntil = transition.coalesceUntil;
		if (transition.shouldWake) {
			queueCoalesceSignal(signalsToSend, pendingId, existingTask, pendingTurn.coalesceSeq);
		}
		pendingTurn.updatedAt = at;
		const combinedBatch = combineBatchMessages(transition.messages);
		await patchIlinkTurnIndex(
			tx,
			pendingId,
			{
				messageCount: transition.messages.length,
				text: combinedBatch.text.slice(0, 200),
				updatedAt: at,
			},
			() => buildIlinkTurnIndexEntry(pendingId, pendingInput, pendingTurn),
		);
		record.taskId = pendingId;
		return true;
	}
	pendingTurn.coalesceUntil = null;
	pendingTurn.updatedAt = at;
	await patchIlinkTurnIndex(tx, pendingId, { updatedAt: at });
	if (transition.shouldWake) {
		queueCoalesceSignal(signalsToSend, pendingId, existingTask, pendingTurn.coalesceSeq);
	}
	peer.pendingTaskId = null;
	return false;
}

async function shouldInitializeTurnIndex(
	tx: Tx,
	plannedTurns: readonly PlannedTurn[],
): Promise<boolean> {
	if (plannedTurns.length === 0) return false;
	const turnIndex = await tx.doc(IlinkTurnIndexDoc);
	if (turnIndex.initialized) return false;
	const existingTurns = await tx.scanTasks({ kind: ILINK_TURN_TASK_NAME, order: "descending" }, 1);
	return existingTurns.items.length === 0;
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
	const plannedTurns: PlannedTurn[] = [];
	const openPlannedByPeer = new Map<string, PlannedTurn>();
	const signalsToSend = new Map<number, number>();
	const ignoredSenders = new Set<string>();
	let admitted = 0;
	let duplicates = 0;
	let ignored = 0;

	for (const message of messages) {
		const status = await admitMessageRecord(tx, message, deps.allowedUsers, account.ownerUserId, at);
		if (status.kind === "duplicate") {
			duplicates += 1;
			continue;
		}
		if (status.kind === "ignored") {
			ignoredSenders.add(message.fromUserId);
			ignored += 1;
			continue;
		}
		const peer = await updatePeerContext(tx, message);
		const { entry, isCommand } = buildTurnMessageEntry(message, deps.mediaPublicUrl);

		if (
			tryCoalesceIntoOpenPlanned(
				openPlannedByPeer,
				message.fromUserId,
				entry,
				isCommand,
				deps.coalescePolicy,
				at,
			) ||
			(await tryCoalesceIntoPendingTurn(
				tx,
				peer,
				status.record,
				entry,
				isCommand,
				existingPendingTasks,
				signalsToSend,
				deps.coalescePolicy,
				at,
			))
		) {
			admitted += 1;
			continue;
		}

		const planned: PlannedTurn = {
			peerId: message.fromUserId,
			messages: [entry],
			coalesceUntil: isCommand ? null : computeCoalesceUntil(deps.coalescePolicy, [entry], at, at),
		};
		plannedTurns.push(planned);
		if (!isCommand) {
			openPlannedByPeer.set(message.fromUserId, planned);
		}
		admitted += 1;
	}

	return {
		plannedTurns,
		openPlannedByPeer,
		signalsToSend,
		markTurnIndexInitialized: await shouldInitializeTurnIndex(tx, plannedTurns),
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
