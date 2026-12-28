import type { JsonValue } from "@earendil-works/chord/json";
import {
	ILINK_MAX_TEXT_BYTES,
	IlinkItemType,
	IlinkMessageType,
	type IlinkRawItem,
	type IlinkRawMessage,
} from "./protocol.ts";

export interface IlinkMediaRef {
	[key: string]: JsonValue;
	key: string;
	kind: string;
	fileName: string | null;
	contentType: string | null;
	size: number;
}

/**
 * A WeChat message after the relay has stripped the protocol envelope. This is
 * the only shape that crosses from the relay into durable storage.
 */
export interface IlinkInboundMessage {
	[key: string]: JsonValue;
	messageId: string;
	fromUserId: string;
	contextToken: string | null;
	createdAt: number;
	text: string;
	kinds: string[];
	media?: IlinkMediaRef[];
}

export type NormalizeResult =
	| { kind: "message"; message: IlinkInboundMessage }
	| { kind: "skip"; reason: string };

const MAX_INBOUND_TEXT = 8_000;
const MAX_ID_LENGTH = 200;
export const MAX_INBOUND_MEDIA_ITEMS = 16;

function itemKind(type: number | undefined): string {
	switch (type) {
		case IlinkItemType.text:
			return "text";
		case IlinkItemType.image:
			return "image";
		case IlinkItemType.voice:
			return "voice";
		case IlinkItemType.file:
			return "file";
		case IlinkItemType.video:
			return "video";
		default:
			return "unknown";
	}
}

function itemText(item: IlinkRawItem): string {
	switch (item.type) {
		case IlinkItemType.text:
			return item.text_item?.text?.trim() ?? "";
		case IlinkItemType.voice: {
			const transcript = item.voice_item?.text?.trim();
			return transcript ? transcript : "[语音]";
		}
		case IlinkItemType.image:
			return "[图片]";
		case IlinkItemType.file: {
			const name = item.file_item?.file_name?.trim();
			return name ? `[文件: ${name}]` : "[文件]";
		}
		case IlinkItemType.video:
			return "[视频]";
		default:
			return "[不支持的消息]";
	}
}

function quotedText(item: IlinkRawItem): string | null {
	const reference = item.ref_msg;
	if (!reference) return null;
	const quoted = reference.message_item ? itemText(reference.message_item) : "";
	const title = reference.title?.trim() ?? "";
	const summary = [title, quoted].filter((part) => part !== "").join(" ");
	return summary === "" ? null : `> ${summary.slice(0, 500)}`;
}

function messageIdOf(raw: IlinkRawMessage): string | null {
	if (typeof raw.message_id === "number" && Number.isFinite(raw.message_id)) {
		return String(raw.message_id);
	}
	if (typeof raw.message_id === "string" && raw.message_id !== "") return raw.message_id;
	for (const item of raw.item_list ?? []) {
		if (typeof item.msg_id === "string" && item.msg_id.trim() !== "") return item.msg_id.trim();
	}
	if (typeof raw.client_id === "string" && raw.client_id !== "") return `client:${raw.client_id}`;
	if (typeof raw.seq === "number" && raw.from_user_id) return `seq:${raw.from_user_id}:${raw.seq}`;
	return null;
}

export function normalizeInbound(raw: IlinkRawMessage, now: number): NormalizeResult {
	if (raw.message_type === IlinkMessageType.bot) {
		return { kind: "skip", reason: "bot message" };
	}
	if (typeof raw.group_id === "string" && raw.group_id !== "") {
		return { kind: "skip", reason: "group message" };
	}
	const fromUserId = raw.from_user_id?.trim();
	if (!fromUserId) return { kind: "skip", reason: "no sender" };
	const messageId = messageIdOf(raw);
	if (!messageId) return { kind: "skip", reason: "no message id" };

	const items = Array.isArray(raw.item_list) ? raw.item_list : [];
	const lines: string[] = [];
	for (const item of items) {
		const quote = quotedText(item);
		if (quote) lines.push(quote);
		const text = itemText(item);
		if (text !== "") lines.push(text);
	}
	const text = lines.join("\n").trim() || "[空消息]";
	return {
		kind: "message",
		message: {
			messageId: messageId.slice(0, MAX_ID_LENGTH),
			fromUserId: fromUserId.slice(0, MAX_ID_LENGTH),
			contextToken: raw.context_token?.trim() || null,
			createdAt:
				typeof raw.create_time_ms === "number" && raw.create_time_ms > 0
					? raw.create_time_ms
					: now,
			text: text.slice(0, MAX_INBOUND_TEXT),
			kinds: items.length === 0 ? ["text"] : items.map((item) => itemKind(item.type)),
		},
	};
}

function isBoundedString(value: unknown, max: number): value is string {
	return typeof value === "string" && value !== "" && value.length <= max;
}

function isMediaRef(value: unknown): value is IlinkMediaRef {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		isBoundedString(record.key, 256) &&
		isBoundedString(record.kind, 32) &&
		(record.fileName === null || isBoundedString(record.fileName, 256)) &&
		(record.contentType === null || isBoundedString(record.contentType, 128)) &&
		typeof record.size === "number" &&
		Number.isFinite(record.size) &&
		record.size >= 0
	);
}

/** Validates a relay payload; the durable side never trusts the relay's shape. */
export function isInboundMessage(value: unknown): value is IlinkInboundMessage {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		isBoundedString(record.messageId, MAX_ID_LENGTH) &&
		isBoundedString(record.fromUserId, MAX_ID_LENGTH) &&
		(record.contextToken === null || isBoundedString(record.contextToken, 4_096)) &&
		typeof record.createdAt === "number" &&
		Number.isFinite(record.createdAt) &&
		isBoundedString(record.text, MAX_INBOUND_TEXT) &&
		Array.isArray(record.kinds) &&
		record.kinds.every((kind) => typeof kind === "string") &&
		(record.media === undefined ||
			(Array.isArray(record.media) &&
				record.media.length <= MAX_INBOUND_MEDIA_ITEMS &&
				record.media.every((item) => isMediaRef(item))))
	);
}

/**
 * WeChat renders plain text. Keep code and list structure but drop Markdown
 * syntax that would otherwise show up as stray symbols.
 */
export function formatForWechat(markdown: string): string {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const output: string[] = [];
	let inFence = false;
	for (const line of lines) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) {
			output.push(line);
			continue;
		}
		output.push(
			line
				.replace(/^\s{0,3}#{1,6}\s+/, "")
				.replace(/\*\*(.+?)\*\*/g, "$1")
				.replace(/__(.+?)__/g, "$1")
				.replace(/`([^`]+)`/g, "$1")
				.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, "$1 $2")
				.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
				.replace(/^\s*[-*]\s+/, "• "),
		);
	}
	return output.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const utf8Encoder = new TextEncoder();

function utf8Bytes(text: string): number {
	return utf8Encoder.encode(text).byteLength;
}

function hardSplit(text: string, maxChars: number, maxBytes: number): string[] {
	const parts: string[] = [];
	let current = "";
	let currentBytes = 0;
	for (const char of text) {
		const charBytes = utf8Bytes(char);
		if (
			current !== "" &&
			(current.length + char.length > maxChars || currentBytes + charBytes > maxBytes)
		) {
			parts.push(current);
			current = char;
			currentBytes = charBytes;
		} else {
			current += char;
			currentBytes += charBytes;
		}
	}
	if (current !== "") parts.push(current);
	return parts;
}

export const WECHAT_MAX_CHUNK_CHARS = 1_800;
export const WECHAT_MAX_CHUNKS = 8;

/**
 * Splits a reply into WeChat-sized messages on paragraph, then line, then hard
 * boundaries, respecting both character and UTF-8 byte limits. A reply longer
 * than the chunk budget is cut with a notice instead of flooding the chat.
 */
export function splitForWechat(
	text: string,
	maxChars = WECHAT_MAX_CHUNK_CHARS,
	maxChunks = WECHAT_MAX_CHUNKS,
	maxBytes = ILINK_MAX_TEXT_BYTES,
): string[] {
	const trimmed = text.trim();
	if (trimmed === "") return [];
	const fits = (candidate: string): boolean =>
		candidate.length <= maxChars && utf8Bytes(candidate) <= maxBytes;
	const pieces: string[] = [];
	for (const paragraph of trimmed.split(/\n{2,}/)) {
		if (fits(paragraph)) {
			pieces.push(paragraph);
			continue;
		}
		for (const line of paragraph.split("\n")) {
			pieces.push(...(fits(line) ? [line] : hardSplit(line, maxChars, maxBytes)));
		}
	}
	const chunks: string[] = [];
	let current = "";
	for (const piece of pieces) {
		const separator = current === "" ? "" : "\n\n";
		const candidate = current + separator + piece;
		if (fits(candidate)) {
			current = candidate;
			continue;
		}
		if (current !== "") chunks.push(current);
		current = piece;
	}
	if (current !== "") chunks.push(current);
	if (chunks.length <= maxChunks) return chunks;
	const kept = chunks.slice(0, maxChunks);
	const notice = "\n\n（回复过长，已截断）";
	const last = kept[maxChunks - 1] ?? "";
	kept[maxChunks - 1] = `${last.slice(0, Math.max(0, maxChars - notice.length))}${notice}`;
	return kept;
}
