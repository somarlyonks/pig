import type { JsonValue } from "@earendil-works/chord/json";
import type { TaskId } from "@earendil-works/pi-durable";
import {
	turnDocKey,
	type IlinkTurnIndexEntry,
	type IlinkTurnMessage,
	type IlinkTurnStatus,
	type IlinkTurnValue,
} from "./docs.ts";
import type { IlinkMediaRef } from "./messages.ts";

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
