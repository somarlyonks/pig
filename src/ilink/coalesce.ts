import { isAllowedPeer } from "./contracts.ts";
import type { IlinkTurnMessage } from "./docs.ts";
import type { IlinkInboundMessage, IlinkMediaRef } from "./messages.ts";

export { isAllowedPeer };

export const DEFAULT_MAX_BATCH_MESSAGES = 20;
export const DEFAULT_MAX_BATCH_TEXT_CHARS = 24_000;
export const MAX_BATCH_MEDIA = 16;
export const DEFAULT_MEDIA_COALESCE_MS = 8_000;

const MEDIA_ONLY_KINDS = new Set(["image", "file", "video"]);

export interface IlinkCoalescePolicyInput {
	coalesceMs?: number;
	maxCoalesceMs?: number;
	mediaCoalesceMs?: number;
	maxMediaCoalesceMs?: number;
	maxBatchMessages?: number;
	maxBatchTextChars?: number;
}

export interface IlinkCoalescePolicy {
	coalesceMs: number;
	maxCoalesceMs: number;
	mediaCoalesceMs: number;
	maxMediaCoalesceMs: number;
	maxBatchMessages: number;
	maxBatchTextChars: number;
}

export function normalizeCoalescePolicy(config: IlinkCoalescePolicyInput): IlinkCoalescePolicy {
	const coalesceMs = Math.max(0, config.coalesceMs ?? 0);
	const maxCoalesceMs =
		coalesceMs > 0
			? Math.max(coalesceMs, config.maxCoalesceMs ?? Math.min(15_000, coalesceMs * 4))
			: 0;
	const mediaCoalesceMs =
		config.mediaCoalesceMs !== undefined
			? Math.max(0, config.mediaCoalesceMs)
			: coalesceMs > 0
				? Math.max(coalesceMs, DEFAULT_MEDIA_COALESCE_MS)
				: 0;
	const maxMediaCoalesceMs =
		mediaCoalesceMs > 0
			? Math.max(
					mediaCoalesceMs,
					maxCoalesceMs,
					config.maxMediaCoalesceMs ?? Math.min(30_000, Math.max(20_000, mediaCoalesceMs * 2)),
				)
			: maxCoalesceMs;
	const maxBatchMessages = Math.max(1, config.maxBatchMessages ?? DEFAULT_MAX_BATCH_MESSAGES);
	const maxBatchTextChars = Math.max(1, config.maxBatchTextChars ?? DEFAULT_MAX_BATCH_TEXT_CHARS);
	return {
		coalesceMs,
		maxCoalesceMs,
		mediaCoalesceMs,
		maxMediaCoalesceMs,
		maxBatchMessages,
		maxBatchTextChars,
	};
}

export function isMediaOnlyMessage(message: Pick<IlinkInboundMessage, "kinds">): boolean {
	return (
		message.kinds.length > 0 &&
		message.kinds.every((kind) => MEDIA_ONLY_KINDS.has(kind))
	);
}

export function canAppendToBatch(
	existing: readonly IlinkTurnMessage[],
	next: IlinkTurnMessage,
	maxMessages: number,
	maxTextChars: number,
): boolean {
	if (existing.length >= maxMessages) return false;
	let textChars = next.text.length;
	let mediaCount = next.media?.length ?? 0;
	for (const item of existing) {
		textChars += item.text.length + 2;
		mediaCount += item.media?.length ?? 0;
	}
	return textChars <= maxTextChars && mediaCount <= MAX_BATCH_MEDIA;
}

export function computeCoalesceUntil(
	policy: Pick<
		IlinkCoalescePolicy,
		"coalesceMs" | "maxCoalesceMs" | "mediaCoalesceMs" | "maxMediaCoalesceMs"
	>,
	messages: readonly IlinkTurnMessage[],
	firstAt: number,
	nowMs: number,
): number | null {
	const allMediaOnly = messages.every((item) => item.mediaOnly === true);
	const startedMediaOnly = messages[0]?.mediaOnly === true;
	const windowMs = allMediaOnly ? policy.mediaCoalesceMs : policy.coalesceMs;
	if (windowMs <= 0) return null;
	const capMs = allMediaOnly || startedMediaOnly ? policy.maxMediaCoalesceMs : policy.maxCoalesceMs;
	return Math.min(firstAt + capMs, nowMs + windowMs);
}

export interface CoalesceTransitionInput {
	policy: IlinkCoalescePolicy;
	existingMessages: readonly IlinkTurnMessage[];
	nextMessage: IlinkTurnMessage;
	isCommand: boolean;
	prevCoalesceUntil: number | null;
	firstAdmittedAt: number;
	nowMs: number;
}

export type CoalesceTransition =
	| {
			kind: "append";
			messages: IlinkTurnMessage[];
			coalesceUntil: number | null;
			shouldWake: boolean;
	  }
	| {
			kind: "seal";
			coalesceUntil: null;
			shouldWake: boolean;
	  };

export function evaluateCoalesceTransition(input: CoalesceTransitionInput): CoalesceTransition {
	const {
		policy,
		existingMessages,
		nextMessage,
		isCommand,
		prevCoalesceUntil,
		firstAdmittedAt,
		nowMs,
	} = input;
	if (
		!isCommand &&
		canAppendToBatch(
			existingMessages,
			nextMessage,
			policy.maxBatchMessages,
			policy.maxBatchTextChars,
		)
	) {
		const messages = [...existingMessages, nextMessage];
		const coalesceUntil = computeCoalesceUntil(policy, messages, firstAdmittedAt, nowMs);
		const shouldWake =
			prevCoalesceUntil !== null &&
			(coalesceUntil === null || coalesceUntil < prevCoalesceUntil);
		return { kind: "append", messages, coalesceUntil, shouldWake };
	}
	return {
		kind: "seal",
		coalesceUntil: null,
		shouldWake: prevCoalesceUntil !== null,
	};
}

function mediaUrl(baseUrl: string | null | undefined, key: string): string | null {
	if (!baseUrl) return null;
	return `${baseUrl.replace(/\/+$/, "")}/${key.replace(/^\/+/, "")}`;
}

export function formatTurnText(
	text: string,
	media: readonly IlinkMediaRef[] | undefined,
	mediaPublicUrl: string | null | undefined,
): string {
	if (!media || media.length === 0) return text;
	const lines = media.map((item) => {
		const url = mediaUrl(mediaPublicUrl, item.key);
		const loc = url ? url : `r2_key=${item.key}`;
		const label = item.fileName ? `${item.fileName}, ` : "";
		return `[附件 ${item.kind}: ${label}${item.size} bytes, ${loc}]`;
	});
	return `${text}\n${lines.join("\n")}`;
}
