import type { JsonValue } from "@earendil-works/chord/json";
import { defineDocFamily, defineSignal } from "@earendil-works/pi-durable";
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
