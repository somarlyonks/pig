import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineDocFamily, defineSignal, type Tx } from "@earendil-works/pi-durable";
import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import type { IlinkMediaRef } from "./messages.ts";

/** Wakes a turn sleeping in its coalesce window when text/command shortens or seals its deadline. */
export const IlinkCoalesceSignal = defineSignal({
	name: "pig.ilink.coalesce",
	version: 1,
	schema: { type: "boolean" as const },
});

export type IlinkAccountStatus = "unconfigured" | "active" | "expired";

/** One iLink bot login: credentials the relay polls with, and its cursor. */
export interface IlinkAccountValue {
	[key: string]: JsonValue;
	status: IlinkAccountStatus;
	botToken: string | null;
	baseUrl: string | null;
	botId: string | null;
	ownerUserId: string | null;
	cursor: string;
	cursorAt: number;
	credentialsAt: number;
	statusReason: string | null;
	updatedAt: number;
}

export interface IlinkMessageValue {
	[key: string]: JsonValue;
	processed: boolean;
	taskId: number | null;
	ignored: string | null;
	at: number;
}

/** One inbound WeChat message buffered inside a coalesced turn. */
export interface IlinkTurnMessage {
	[key: string]: JsonValue;
	messageId: string;
	text: string;
	receivedAt: number;
	media?: IlinkMediaRef[];
	/** True when the message only carried image/file/video items with no text or voice. */
	mediaOnly?: boolean;
}

/** One WeChat user talking to the bot: their conversation and reply token. */
export interface IlinkPeerValue {
	[key: string]: JsonValue;
	conversationId: number | null;
	modelLabel: string | null;
	contextToken: string | null;
	contextAt: number;
	tailTaskId: number | null;
	/** Open queued turn that can absorb additional normal messages before answering starts. */
	pendingTaskId?: number | null;
	turns: number;
	lastMessageAt: number;
}

export type IlinkTurnStatus =
	| "queued"
	| "answering"
	| "delivering"
	| "delivered"
	| "failed"
	| "cancelled";

export interface IlinkTurnValue {
	[key: string]: JsonValue;
	status: IlinkTurnStatus;
	/** Ordered inbound messages coalesced into this turn; absent on legacy single-message turns. */
	messages?: IlinkTurnMessage[];
	/** Host timestamp when the first message in this turn was admitted. */
	firstAdmittedAt?: number | null;
	/** Host timestamp until which a queued turn sleeps to coalesce rapid-fire bursts. */
	coalesceUntil?: number | null;
	/** Monotonic signal key generation for the turn's current coalesce sleep. */
	coalesceSeq?: number;
	answer: string | null;
	chunks: number;
	delivered: number;
	attempt: number;
	error: string | null;
	cacheMetrics: PromptCacheMetrics | null;
	updatedAt: number;
}

export const MAX_ILINK_TURN_INDEX_ENTRIES = 100;

export interface IlinkTurnIndexEntry {
	[key: string]: JsonValue;
	id: string;
	peerId: string;
	messageId: string;
	messageCount: number;
	text: string;
	status: IlinkTurnStatus;
	attempt: number;
	chunks: number;
	delivered: number;
	error: string | null;
	cacheMetrics: PromptCacheMetrics | null;
	receivedAt: number;
	updatedAt: number;
}

export interface IlinkTurnIndexValue {
	[key: string]: JsonValue;
	initialized: boolean;
	entries: IlinkTurnIndexEntry[];
}

export const ACCOUNT_DOC_KEY = "account";

export function messageDocKey(messageId: string): string {
	return `m:${messageId}`;
}

export function turnDocKey(taskId: number): string {
	return String(taskId);
}

export const IlinkAccountDoc = defineDocFamily<IlinkAccountValue, null>({
	kind: "pig.ilink.account",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({
		status: "unconfigured",
		botToken: null,
		baseUrl: null,
		botId: null,
		ownerUserId: null,
		cursor: "",
		cursorAt: 0,
		credentialsAt: 0,
		statusReason: null,
		updatedAt: 0,
	}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

export const IlinkMessageDoc = defineDocFamily<IlinkMessageValue, null>({
	kind: "pig.ilink.message",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ processed: false, taskId: null, ignored: null, at: 0 }),
	checkpointWhen: () => false,
});

export const IlinkPeerDoc = defineDocFamily<IlinkPeerValue, null>({
	kind: "pig.ilink.peer",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({
		conversationId: null,
		modelLabel: null,
		contextToken: null,
		contextAt: 0,
		tailTaskId: null,
		pendingTaskId: null,
		turns: 0,
		lastMessageAt: 0,
	}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

export const IlinkTurnDoc = defineDocFamily<IlinkTurnValue, null>({
	kind: "pig.ilink.turn",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({
		status: "queued",
		messages: [],
		firstAdmittedAt: null,
		coalesceUntil: null,
		coalesceSeq: 0,
		answer: null,
		chunks: 0,
		delivered: 0,
		attempt: 1,
		error: null,
		cacheMetrics: null,
		updatedAt: 0,
	}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

export const IlinkTurnIndexDoc = defineDoc<IlinkTurnIndexValue>({
	kind: "pig.ilink.turn-index",
	version: 1,
	scope: "session",
	initial: () => ({ initialized: false, entries: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

function cloneTurnIndexEntry(entry: IlinkTurnIndexEntry): IlinkTurnIndexEntry {
	return {
		id: entry.id,
		peerId: entry.peerId,
		messageId: entry.messageId,
		messageCount: entry.messageCount,
		text: entry.text,
		status: entry.status,
		attempt: entry.attempt,
		chunks: entry.chunks,
		delivered: entry.delivered,
		error: entry.error,
		cacheMetrics: entry.cacheMetrics ? { ...entry.cacheMetrics } : null,
		receivedAt: entry.receivedAt,
		updatedAt: entry.updatedAt,
	};
}

function compareDescendingTurnId(a: { id: string }, b: { id: string }): number {
	return Number(b.id) - Number(a.id);
}

function insertTurnIndexDescending(
	entries: IlinkTurnIndexEntry[],
	next: IlinkTurnIndexEntry,
	maxEntries: number,
): void {
	const existingIndex = entries.findIndex((item) => item.id === next.id);
	if (existingIndex >= 0) {
		entries[existingIndex] = next;
		return;
	}
	const nextId = Number(next.id);
	if (entries.length >= maxEntries) {
		const oldest = entries[entries.length - 1];
		if (oldest && nextId < Number(oldest.id)) {
			return;
		}
	}
	let insertAt = entries.findIndex((item) => Number(item.id) < nextId);
	if (insertAt < 0) insertAt = entries.length;
	entries.splice(insertAt, 0, next);
	if (entries.length > maxEntries) {
		entries.splice(maxEntries);
	}
}

export async function upsertIlinkTurnIndex(
	tx: Tx,
	entry: IlinkTurnIndexEntry,
	options?: { markInitialized?: boolean },
): Promise<void> {
	const index = await tx.doc(IlinkTurnIndexDoc);
	if (options?.markInitialized) {
		index.initialized = true;
	}
	insertTurnIndexDescending(index.entries, cloneTurnIndexEntry(entry), MAX_ILINK_TURN_INDEX_ENTRIES);
}

export interface IlinkTurnIndexPatch {
	peerId?: string;
	messageId?: string;
	messageCount?: number;
	text?: string;
	status?: IlinkTurnStatus;
	attempt?: number;
	chunks?: number;
	delivered?: number;
	error?: string | null;
	cacheMetrics?: PromptCacheMetrics | null;
	receivedAt?: number;
	updatedAt?: number;
}

export async function patchIlinkTurnIndex(
	tx: Tx,
	taskId: number,
	patch: IlinkTurnIndexPatch,
	fallback?: () => IlinkTurnIndexEntry,
): Promise<void> {
	const index = await tx.doc(IlinkTurnIndexDoc);
	const id = turnDocKey(taskId);
	const existing = index.entries.find((item) => item.id === id);
	if (existing) {
		if (patch.peerId !== undefined) existing.peerId = patch.peerId;
		if (patch.messageId !== undefined) existing.messageId = patch.messageId;
		if (patch.messageCount !== undefined) existing.messageCount = patch.messageCount;
		if (patch.text !== undefined) existing.text = patch.text;
		if (patch.status !== undefined) existing.status = patch.status;
		if (patch.attempt !== undefined) existing.attempt = patch.attempt;
		if (patch.chunks !== undefined) existing.chunks = patch.chunks;
		if (patch.delivered !== undefined) existing.delivered = patch.delivered;
		if (patch.error !== undefined) existing.error = patch.error;
		if (patch.cacheMetrics !== undefined) {
			existing.cacheMetrics = patch.cacheMetrics ? { ...patch.cacheMetrics } : null;
		}
		if (patch.receivedAt !== undefined) existing.receivedAt = patch.receivedAt;
		if (patch.updatedAt !== undefined) existing.updatedAt = patch.updatedAt;
		return;
	}
	if (fallback) {
		insertTurnIndexDescending(
			index.entries,
			cloneTurnIndexEntry({ ...fallback(), ...patch, id }),
			MAX_ILINK_TURN_INDEX_ENTRIES,
		);
	}
}

export function isTerminalTurnStatus(status: IlinkTurnStatus): boolean {
	return status === "delivered" || status === "failed" || status === "cancelled";
}

export async function backfillIlinkTurnIndex(
	tx: Tx,
	entries: readonly IlinkTurnIndexEntry[],
): Promise<IlinkTurnIndexEntry[]> {
	const index = await tx.doc(IlinkTurnIndexDoc);
	if (index.initialized) {
		return index.entries.map(cloneTurnIndexEntry);
	}
	const merged = new Map<string, IlinkTurnIndexEntry>();
	for (const existing of index.entries) {
		merged.set(existing.id, cloneTurnIndexEntry(existing));
	}
	for (const entry of entries) {
		const existing = merged.get(entry.id);
		if (!existing || (!isTerminalTurnStatus(existing.status) && isTerminalTurnStatus(entry.status))) {
			merged.set(entry.id, cloneTurnIndexEntry(entry));
		}
	}
	const sorted = [...merged.values()]
		.sort(compareDescendingTurnId)
		.slice(0, MAX_ILINK_TURN_INDEX_ENTRIES);
	index.entries = sorted;
	index.initialized = true;
	return sorted;
}
