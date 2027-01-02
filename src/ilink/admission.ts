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
	type CoalesceTransition,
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
	type IlinkTurnIndexEntry,
	type IlinkTurnIndexPatch,
	type IlinkTurnMessage,
	type IlinkTurnValue,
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

type PendingTaskRecord = TaskRecord<unknown, unknown, unknown> | undefined;

interface AdmissionTxContext {
	tx: Tx;
	deps: IlinkAdmissionDeps;
	account: IlinkAccountValue;
	at: number;
	existingPendingTasks: Map<number, PendingTaskRecord>;
	signalsToSend: Map<number, number>;
	allowedPeers: Map<string, boolean>;
	peers: Map<string, IlinkPeerValue>;
	messages: Map<string, IlinkMessageValue>;
}

interface PlannedTurn {
	peerId: string;
	messages: IlinkTurnMessage[];
	coalesceUntil: number | null;
}

interface BatchAdmissionPlan {
	plannedTurns: PlannedTurn[];
	openPlannedByPeer: Map<string, PlannedTurn>;
	markTurnIndexInitialized: boolean;
	admitted: number;
	duplicates: number;
	ignored: number;
	ignoredSenders: string[];
}

interface PendingTurnCandidate {
	record: IlinkMessageValue;
	entry: IlinkTurnMessage;
	isCommand: boolean;
}

interface OpenPendingTurn {
	pendingId: number;
	existingTask: TaskRecord<unknown, unknown, unknown>;
	pendingTurn: IlinkTurnValue;
	pendingInput: IlinkTurnInput;
}

type MessageAdmissionStatus =
	| { kind: "duplicate" }
	| { kind: "ignored" }
	| { kind: "admitted"; record: IlinkMessageValue };

function createAdmissionTxContext(
	tx: Tx,
	deps: IlinkAdmissionDeps,
	account: IlinkAccountValue,
	at: number,
): AdmissionTxContext {
	return {
		tx,
		deps,
		account,
		at,
		existingPendingTasks: new Map(),
		signalsToSend: new Map(),
		allowedPeers: new Map(),
		peers: new Map(),
		messages: new Map(),
	};
}

function isPeerAllowed(ctx: AdmissionTxContext, peerId: string): boolean {
	const cached = ctx.allowedPeers.get(peerId);
	if (cached !== undefined) return cached;
	const allowed = isAllowedPeer(peerId, ctx.deps.allowedUsers, ctx.account.ownerUserId);
	ctx.allowedPeers.set(peerId, allowed);
	return allowed;
}

async function getPeerDoc(ctx: AdmissionTxContext, peerId: string): Promise<IlinkPeerValue> {
	const cached = ctx.peers.get(peerId);
	if (cached) return cached;
	const peer = await ctx.tx.doc(IlinkPeerDoc, peerId, null);
	ctx.peers.set(peerId, peer);
	return peer;
}

async function getMessageDoc(
	ctx: AdmissionTxContext,
	messageId: string,
): Promise<IlinkMessageValue> {
	const cached = ctx.messages.get(messageId);
	if (cached) return cached;
	const record = await ctx.tx.doc(IlinkMessageDoc, messageDocKey(messageId), null);
	ctx.messages.set(messageId, record);
	return record;
}

function queueCoalesceSignal(ctx: AdmissionTxContext, open: OpenPendingTurn): void {
	const seq = open.pendingTurn.coalesceSeq;
	if (
		open.existingTask.state.status !== "sleeping" ||
		!seq ||
		seq <= 0 ||
		ctx.signalsToSend.has(open.pendingId)
	) {
		return;
	}
	ctx.signalsToSend.set(open.pendingId, seq);
}

async function admitMessageRecord(
	ctx: AdmissionTxContext,
	message: IlinkInboundMessage,
): Promise<MessageAdmissionStatus> {
	const record = await getMessageDoc(ctx, message.messageId);
	if (record.processed) return { kind: "duplicate" };
	record.processed = true;
	record.at = ctx.at;
	if (!isPeerAllowed(ctx, message.fromUserId)) {
		record.ignored = "sender not allowed";
		return { kind: "ignored" };
	}
	return { kind: "admitted", record };
}

async function updatePeerContext(
	ctx: AdmissionTxContext,
	message: IlinkInboundMessage,
): Promise<IlinkPeerValue> {
	const peer = await getPeerDoc(ctx, message.fromUserId);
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
	ctx: AdmissionTxContext,
	openPlannedByPeer: Map<string, PlannedTurn>,
	peerId: string,
	candidate: Pick<PendingTurnCandidate, "entry" | "isCommand">,
): boolean {
	const openPlanned = openPlannedByPeer.get(peerId);
	if (!openPlanned) return false;
	const transition = evaluateCoalesceTransition({
		policy: ctx.deps.coalescePolicy,
		existingMessages: openPlanned.messages,
		nextMessage: candidate.entry,
		isCommand: candidate.isCommand,
		prevCoalesceUntil: openPlanned.coalesceUntil,
		firstAdmittedAt: ctx.at,
		nowMs: ctx.at,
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

function isOpenPendingTask(
	task: TaskRecord<unknown, unknown, unknown>,
	turn: IlinkTurnValue,
): boolean {
	return (
		turn.status === "queued" &&
		task.state.status !== "terminal" &&
		!task.abortRequested &&
		Boolean(task.input)
	);
}

async function loadOpenPendingTurn(
	ctx: AdmissionTxContext,
	peer: IlinkPeerValue,
): Promise<OpenPendingTurn | null> {
	const pendingId = peer.pendingTaskId;
	if (pendingId == null) return null;
	const existingTask = ctx.existingPendingTasks.get(pendingId);
	if (!existingTask) {
		peer.pendingTaskId = null;
		return null;
	}
	const pendingTurn = await ctx.tx.doc(IlinkTurnDoc, turnDocKey(pendingId), null);
	if (!isOpenPendingTask(existingTask, pendingTurn)) {
		peer.pendingTaskId = null;
		return null;
	}
	return {
		pendingId,
		existingTask,
		pendingTurn,
		pendingInput: existingTask.input as IlinkTurnInput,
	};
}

async function applyPendingTurnTransition(
	ctx: AdmissionTxContext,
	open: OpenPendingTurn,
	transition: CoalesceTransition,
	firstAt: number,
): Promise<void> {
	const { pendingId, pendingTurn, pendingInput } = open;
	pendingTurn.coalesceUntil = transition.coalesceUntil;
	pendingTurn.updatedAt = ctx.at;
	if (transition.shouldWake) {
		queueCoalesceSignal(ctx, open);
	}
	let indexPatch: IlinkTurnIndexPatch = { updatedAt: ctx.at };
	let fallback: (() => IlinkTurnIndexEntry) | undefined;
	if (transition.kind === "append") {
		pendingTurn.messages = transition.messages;
		if (transition.coalesceUntil !== null) {
			pendingTurn.firstAdmittedAt = firstAt;
		}
		const combinedBatch = combineBatchMessages(transition.messages);
		indexPatch = {
			messageCount: transition.messages.length,
			text: combinedBatch.text.slice(0, 200),
			updatedAt: ctx.at,
		};
		fallback = () => buildIlinkTurnIndexEntry(pendingId, pendingInput, pendingTurn);
	}
	await patchIlinkTurnIndex(ctx.tx, pendingId, indexPatch, fallback);
}

async function tryCoalesceIntoPendingTurn(
	ctx: AdmissionTxContext,
	peer: IlinkPeerValue,
	candidate: PendingTurnCandidate,
): Promise<boolean> {
	const open = await loadOpenPendingTurn(ctx, peer);
	if (!open) return false;
	const firstAt = open.pendingTurn.firstAdmittedAt ?? ctx.at;
	const transition = evaluateCoalesceTransition({
		policy: ctx.deps.coalescePolicy,
		existingMessages: resolveBatchMessages(open.pendingInput, open.pendingTurn),
		nextMessage: candidate.entry,
		isCommand: candidate.isCommand,
		prevCoalesceUntil: open.pendingTurn.coalesceUntil ?? null,
		firstAdmittedAt: firstAt,
		nowMs: ctx.at,
	});
	await applyPendingTurnTransition(ctx, open, transition, firstAt);
	if (transition.kind === "append") {
		candidate.record.taskId = open.pendingId;
		return true;
	}
	peer.pendingTaskId = null;
	return false;
}

async function shouldInitializeTurnIndex(
	ctx: AdmissionTxContext,
	plannedTurns: readonly PlannedTurn[],
): Promise<boolean> {
	if (plannedTurns.length === 0) return false;
	const turnIndex = await ctx.tx.doc(IlinkTurnIndexDoc);
	if (turnIndex.initialized) return false;
	const existingTurns = await ctx.tx.scanTasks(
		{ kind: ILINK_TURN_TASK_NAME, order: "descending" },
		1,
	);
	return existingTurns.items.length === 0;
}

/**
 * Reads every existing pending task record for allowed peers before any
 * `tx.createTask()` write, since pi-durable transactions reject table reads
 * after table writes.
 */
async function prefetchPendingTasks(
	ctx: AdmissionTxContext,
	messages: readonly IlinkInboundMessage[],
): Promise<void> {
	const seenPeers = new Set<string>();
	for (const message of messages) {
		if (seenPeers.has(message.fromUserId)) continue;
		seenPeers.add(message.fromUserId);
		if (!isPeerAllowed(ctx, message.fromUserId)) {
			continue;
		}
		const peer = await getPeerDoc(ctx, message.fromUserId);
		const pendingId = peer.pendingTaskId;
		if (pendingId != null && !ctx.existingPendingTasks.has(pendingId)) {
			ctx.existingPendingTasks.set(pendingId, await ctx.tx.task(pendingId as TaskId));
		}
	}
}

/**
 * Phase 1: document-only admission and batching plan (no table writes yet, so
 * all `tx.signal()` calls can run before any `tx.createTask()` write).
 */
async function planBatchAdmission(
	ctx: AdmissionTxContext,
	messages: readonly IlinkInboundMessage[],
): Promise<BatchAdmissionPlan> {
	const plannedTurns: PlannedTurn[] = [];
	const openPlannedByPeer = new Map<string, PlannedTurn>();
	const ignoredSenders = new Set<string>();
	let admitted = 0;
	let duplicates = 0;
	let ignored = 0;

	for (const message of messages) {
		const status = await admitMessageRecord(ctx, message);
		if (status.kind === "duplicate") {
			duplicates += 1;
			continue;
		}
		if (status.kind === "ignored") {
			ignoredSenders.add(message.fromUserId);
			ignored += 1;
			continue;
		}
		const peer = await updatePeerContext(ctx, message);
		const { entry, isCommand } = buildTurnMessageEntry(message, ctx.deps.mediaPublicUrl);
		const candidate: PendingTurnCandidate = { record: status.record, entry, isCommand };

		if (
			tryCoalesceIntoOpenPlanned(ctx, openPlannedByPeer, message.fromUserId, candidate) ||
			(await tryCoalesceIntoPendingTurn(ctx, peer, candidate))
		) {
			admitted += 1;
			continue;
		}

		const planned: PlannedTurn = {
			peerId: message.fromUserId,
			messages: [entry],
			coalesceUntil: isCommand
				? null
				: computeCoalesceUntil(ctx.deps.coalescePolicy, [entry], ctx.at, ctx.at),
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
		markTurnIndexInitialized: await shouldInitializeTurnIndex(ctx, plannedTurns),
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
async function dispatchCoalesceSignals(ctx: AdmissionTxContext): Promise<void> {
	if (ctx.signalsToSend.size === 0) return;
	await Promise.all(
		[...ctx.signalsToSend.entries()].map(([taskId, seq]) =>
			ctx.tx.signal(taskId as TaskId, IlinkCoalesceSignal, `w:${seq}`, true),
		),
	);
}

/**
 * Phase 3: create tasks for newly planned turns, link message records, and
 * compare-and-swap the account cursor.
 */
async function commitPlannedTurnsAndCursor(
	ctx: AdmissionTxContext,
	batch: IlinkUpdateBatch,
	plan: BatchAdmissionPlan,
): Promise<IlinkAdmissionResult> {
	let markTurnIndexInitialized = plan.markTurnIndexInitialized;
	for (const planned of plan.plannedTurns) {
		const first = planned.messages[0]!;
		const peer = await getPeerDoc(ctx, planned.peerId);
		const input: IlinkTurnInput = {
			peerId: planned.peerId,
			messageId: first.messageId,
			text: first.text,
			receivedAt: first.receivedAt,
			previousTaskId: peer.tailTaskId,
			...(first.media && first.media.length > 0 ? { media: first.media } : {}),
		};
		const taskId = await ctx.tx.createTask(ctx.deps.turnTask, input, {
			ownership: { kind: "conversation" },
			conversationId: ctx.deps.rootId,
		});
		peer.tailTaskId = taskId;
		peer.pendingTaskId = plan.openPlannedByPeer.get(planned.peerId) === planned ? taskId : null;
		peer.turns += 1;
		const turn = await ctx.tx.doc(IlinkTurnDoc, turnDocKey(taskId), null);
		turn.status = "queued";
		turn.messages = planned.messages;
		turn.firstAdmittedAt = ctx.at;
		turn.coalesceUntil = planned.coalesceUntil;
		turn.updatedAt = ctx.at;
		await upsertIlinkTurnIndex(ctx.tx, buildIlinkTurnIndexEntry(taskId, input, turn), {
			markInitialized: markTurnIndexInitialized,
		});
		markTurnIndexInitialized = false;
		for (const item of planned.messages) {
			const record = await getMessageDoc(ctx, item.messageId);
			record.taskId = taskId;
		}
	}
	const cursorAccepted = batch.cursor === ctx.account.cursor;
	if (cursorAccepted) {
		ctx.account.cursor = batch.nextCursor;
		ctx.account.cursorAt = ctx.at;
	}
	return {
		admitted: plan.admitted,
		duplicates: plan.duplicates,
		ignored: plan.ignored,
		cursorAccepted,
		cursor: ctx.account.cursor,
	};
}

export async function admitIlinkUpdates(
	deps: IlinkAdmissionDeps,
	batch: IlinkUpdateBatch,
): Promise<IlinkAdmissionResult> {
	const at = deps.now();
	const result = await deps.harness.commit(async (tx) => {
		const account = await tx.doc(IlinkAccountDoc, ACCOUNT_DOC_KEY, null);
		const ctx = createAdmissionTxContext(tx, deps, account, at);
		await prefetchPendingTasks(ctx, batch.messages);
		const plan = await planBatchAdmission(ctx, batch.messages);
		await dispatchCoalesceSignals(ctx);
		const admission = await commitPlannedTurnsAndCursor(ctx, batch, plan);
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
