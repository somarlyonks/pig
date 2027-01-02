import { asRecord } from "../json.ts";
import type {
	IlinkAccountStatus,
	IlinkCredentialsInput,
	IlinkUpdateBatch,
} from "./contracts.ts";
import { isInboundMessage, type IlinkInboundMessage } from "./messages.ts";

/** Operations forwarded to the account's Durable Object. */
export type IlinkOperation =
	| "state"
	| "credentials"
	| "updates"
	| "status"
	| "outbox/poll"
	| "outbox/ack"
	| "turns";

export const ILINK_OPERATION_METHODS: Record<IlinkOperation, "GET" | "PUT" | "POST"> = {
	state: "GET",
	credentials: "PUT",
	updates: "POST",
	status: "POST",
	"outbox/poll": "POST",
	"outbox/ack": "POST",
	turns: "GET",
};

export function isIlinkOperation(value: string): value is IlinkOperation {
	return Object.hasOwn(ILINK_OPERATION_METHODS, value);
}

const MAX_CURSOR_LENGTH = 16 * 1024;
const MAX_BATCH_MESSAGES = 200;

export interface IlinkForwardRequest {
	method: string;
	body?: string;
	query?: Record<string, string>;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseJsonObject(text: string): Record<string, unknown> | null {
	try {
		return asRecord(JSON.parse(text)) ?? null;
	} catch {
		return null;
	}
}

function isCursor(value: unknown): value is string {
	return typeof value === "string" && value.length <= MAX_CURSOR_LENGTH;
}

export function parseUpdateBatch(text: string): ParseResult<IlinkUpdateBatch> {
	const body = parseJsonObject(text);
	if (!body) return { ok: false, error: "JSON object required" };
	if (!isCursor(body.cursor) || !isCursor(body.nextCursor)) {
		return { ok: false, error: "cursor and nextCursor must be strings" };
	}
	if (!Array.isArray(body.messages) || body.messages.length > MAX_BATCH_MESSAGES) {
		return { ok: false, error: `messages must be an array of at most ${MAX_BATCH_MESSAGES}` };
	}
	const messages: IlinkInboundMessage[] = [];
	for (const message of body.messages) {
		if (!isInboundMessage(message)) return { ok: false, error: "invalid message" };
		messages.push(message);
	}
	return { ok: true, value: { cursor: body.cursor, nextCursor: body.nextCursor, messages } };
}

function optionalString(value: unknown, max: number): string | null | undefined {
	if (value === null || value === undefined) return null;
	return typeof value === "string" && value !== "" && value.length <= max ? value : undefined;
}

export function parseCredentials(text: string): ParseResult<IlinkCredentialsInput> {
	const body = parseJsonObject(text);
	if (!body) return { ok: false, error: "JSON object required" };
	const botToken = optionalString(body.botToken, 4096);
	const baseUrl = optionalString(body.baseUrl, 512);
	const botId = optionalString(body.botId, 200);
	const ownerUserId = optionalString(body.ownerUserId, 200);
	if (!botToken || !baseUrl || !/^https?:\/\/[^\s]+$/.test(baseUrl)) {
		return { ok: false, error: "botToken and an http(s) baseUrl are required" };
	}
	if (botId === undefined || ownerUserId === undefined) {
		return { ok: false, error: "botId and ownerUserId must be strings or null" };
	}
	return { ok: true, value: { botToken, baseUrl, botId, ownerUserId } };
}

export function parseStatus(
	text: string,
): ParseResult<{ status: IlinkAccountStatus; reason: string | null }> {
	const body = parseJsonObject(text);
	if (!body) return { ok: false, error: "JSON object required" };
	if (body.status !== "active" && body.status !== "expired") {
		return { ok: false, error: "status must be active or expired" };
	}
	const reason = optionalString(body.reason, 500);
	return { ok: true, value: { status: body.status, reason: reason ?? null } };
}

export function parseOutboxAck(
	text: string,
): ParseResult<{ id: string; error: string | null; retryable: boolean }> {
	const body = parseJsonObject(text);
	const id = typeof body?.id === "string" ? body.id : "";
	if (!id) return { ok: false, error: "id is required" };
	const error = typeof body?.error === "string" ? body.error : null;
	const retryable = typeof body?.retryable === "boolean" ? body.retryable : true;
	return { ok: true, value: { id, error, retryable } };
}

/** Builds the internal request a Worker sends to the account's Durable Object. */
export function ilinkDoRequest(operation: IlinkOperation, forward: IlinkForwardRequest): Request {
	const url = new URL(`https://ilink-do/${operation}`);
	for (const [key, value] of Object.entries(forward.query ?? {})) {
		url.searchParams.set(key, value);
	}
	return new Request(url, {
		method: forward.method,
		headers: { "content-type": "application/json" },
		...(forward.body === undefined ? {} : { body: forward.body }),
	});
}
