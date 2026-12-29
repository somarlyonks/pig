import { readBoundedRequestBody } from "../bounded-body.ts";
import { isInboundMessage, type IlinkInboundMessage } from "./messages.ts";
import type { IlinkAccountStatus } from "./docs.ts";
import type { IlinkCredentialsInput, IlinkRuntime, IlinkUpdateBatch } from "./runtime.ts";
import {
	ILINK_SIGNATURE_HEADER,
	ILINK_TIMESTAMP_HEADER,
	hasValidIlinkRequestHeaders,
	verifyIlinkRequest,
} from "./signing.ts";
import { errorMessage } from "../error-text.ts";

/** Operations forwarded to the account's Durable Object. */
export type IlinkOperation =
	| "state"
	| "credentials"
	| "updates"
	| "status"
	| "outbox/poll"
	| "outbox/ack"
	| "turns";

const RELAY_OPERATIONS: Record<string, { method: string; operation: IlinkOperation }> = {
	state: { method: "GET", operation: "state" },
	credentials: { method: "PUT", operation: "credentials" },
	updates: { method: "POST", operation: "updates" },
	status: { method: "POST", operation: "status" },
	"outbox/poll": { method: "POST", operation: "outbox/poll" },
	"outbox/ack": { method: "POST", operation: "outbox/ack" },
};

const ACCOUNT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MEDIA_KEY_PATTERN = /^[A-Za-z0-9._-]{1,160}$/;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_CURSOR_LENGTH = 16 * 1024;
const MAX_BATCH_MESSAGES = 200;

export const ILINK_ROUTE_PREFIX = "/api/ilink/";

export interface IlinkMediaStore {
	put(key: string, data: ArrayBuffer, contentType: string): Promise<void>;
	get(key: string): Promise<{ body: ArrayBuffer; contentType: string } | null>;
}

export interface IlinkForwardRequest {
	method: string;
	body?: string;
	query?: Record<string, string>;
}

export interface IlinkRouteOptions {
	secret: string | undefined;
	adminToken: string | undefined;
	now: () => number;
	media?: IlinkMediaStore;
	forward: (account: string, operation: IlinkOperation, request: IlinkForwardRequest) => Promise<Response>;
}

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

function bearerMatches(request: Request, token: string | undefined): boolean {
	if (!token) return false;
	const header = request.headers.get("authorization");
	if (!header?.startsWith("Bearer ")) return false;
	const provided = header.slice("Bearer ".length).trim();
	if (provided.length !== token.length) return false;
	let difference = 0;
	for (let index = 0; index < provided.length; index += 1) {
		difference |= provided.charCodeAt(index) ^ token.charCodeAt(index);
	}
	return difference === 0;
}

async function handleMediaRoute(
	request: Request,
	url: URL,
	account: string,
	mediaKey: string,
	secret: string,
	now: number,
	media: IlinkMediaStore | undefined,
): Promise<Response> {
	if (!media) return json({ error: "media store is not configured" }, 404);
	if (!MEDIA_KEY_PATTERN.test(mediaKey)) return json({ error: "invalid media key" }, 400);
	if (request.method !== "PUT" && request.method !== "GET") {
		return json({ error: "method not allowed" }, 405);
	}
	const timestamp = request.headers.get(ILINK_TIMESTAMP_HEADER);
	const signature = request.headers.get(ILINK_SIGNATURE_HEADER);
	if (!hasValidIlinkRequestHeaders({ timestamp, signature, now })) {
		return json({ error: "invalid signature" }, 401);
	}
	let buffer: ArrayBuffer;
	if (request.method === "PUT") {
		const bodyResult = await readBoundedRequestBody(request, MAX_MEDIA_BYTES);
		if (!bodyResult.ok) return json({ error: "media too large" }, 413);
		buffer = bodyResult.buffer;
	} else {
		buffer = new ArrayBuffer(0);
	}
	const verified = await verifyIlinkRequest(secret, {
		method: request.method,
		path: `${url.pathname}${url.search}`,
		body: new Uint8Array(buffer),
		timestamp,
		signature,
		now,
	});
	if (!verified) return json({ error: "invalid signature" }, 401);

	const scopedKey = `${account}/${mediaKey}`;
	if (request.method === "PUT") {
		const contentType = request.headers.get("content-type") || "application/octet-stream";
		await media.put(scopedKey, buffer, contentType);
		return json({ ok: true, key: scopedKey, size: buffer.byteLength });
	}
	const object = await media.get(scopedKey);
	if (!object) return json({ error: "not found" }, 404);
	return new Response(object.body, {
		status: 200,
		headers: { "content-type": object.contentType, "cache-control": "private, max-age=3600" },
	});
}

/**
 * Edge routing for `/api/ilink/<account>/<operation>`. Relay calls are verified
 * from the raw body before anything is parsed; media blobs go straight to R2
 * without entering the Durable Object.
 */
export async function routeIlinkRequest(
	request: Request,
	url: URL,
	options: IlinkRouteOptions,
): Promise<Response> {
	if (!options.secret) return json({ error: "not found" }, 404);
	const segments = url.pathname.slice(ILINK_ROUTE_PREFIX.length).split("/");
	const account = segments[0];
	const rest = segments.slice(1);
	if (!account || rest.length === 0 || !ACCOUNT_PATTERN.test(account)) {
		return json({ error: "not found" }, 404);
	}

	if (rest[0] === "media" && rest.length === 2 && rest[1]) {
		return handleMediaRoute(
			request,
			url,
			account,
			rest[1],
			options.secret,
			options.now(),
			options.media,
		);
	}

	const opPath = rest.join("/");
	if (opPath === "turns") {
		if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
		if (!bearerMatches(request, options.adminToken)) {
			return json({ error: "not found" }, options.adminToken ? 401 : 404);
		}
		return options.forward(account, "turns", {
			method: "GET",
			query: { limit: url.searchParams.get("limit") ?? "20" },
		});
	}

	const route = RELAY_OPERATIONS[opPath];
	if (!route) return json({ error: "not found" }, 404);
	if (request.method !== route.method) return json({ error: "method not allowed" }, 405);
	const now = options.now();
	const timestamp = request.headers.get(ILINK_TIMESTAMP_HEADER);
	const signature = request.headers.get(ILINK_SIGNATURE_HEADER);
	if (!hasValidIlinkRequestHeaders({ timestamp, signature, now })) {
		return json({ error: "invalid signature" }, 401);
	}
	const bodyResult = await readBoundedRequestBody(request, MAX_BODY_BYTES);
	if (!bodyResult.ok) return json({ error: "body too large" }, 413);
	const body = new TextDecoder().decode(bodyResult.buffer);
	const verified = await verifyIlinkRequest(options.secret, {
		method: request.method,
		path: `${url.pathname}${url.search}`,
		body,
		timestamp,
		signature,
		now,
	});
	if (!verified) return json({ error: "invalid signature" }, 401);
	return options.forward(account, route.operation, {
		method: request.method,
		...(body === "" ? {} : { body }),
	});
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function objectBody(text: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function isCursor(value: unknown): value is string {
	return typeof value === "string" && value.length <= MAX_CURSOR_LENGTH;
}

export function parseUpdateBatch(text: string): ParseResult<IlinkUpdateBatch> {
	const body = objectBody(text);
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
	const body = objectBody(text);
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

export function parseStatus(text: string): ParseResult<{ status: IlinkAccountStatus; reason: string | null }> {
	const body = objectBody(text);
	if (!body) return { ok: false, error: "JSON object required" };
	if (body.status !== "active" && body.status !== "expired") {
		return { ok: false, error: "status must be active or expired" };
	}
	const reason = optionalString(body.reason, 500);
	return { ok: true, value: { status: body.status, reason: reason ?? null } };
}

/** The account Durable Object's internal API; requests reach it already verified. */
export async function handleIlinkDoRequest(request: Request, runtime: IlinkRuntime): Promise<Response> {
	const url = new URL(request.url);
	const operation = url.pathname.slice(1);
	try {
		if (request.method === "GET" && operation === "state") {
			return json(await runtime.relayState());
		}
		if (request.method === "PUT" && operation === "credentials") {
			const parsed = parseCredentials(await request.text());
			if (!parsed.ok) return json({ error: parsed.error }, 400);
			return json({ ok: true, account: await runtime.setCredentials(parsed.value) });
		}
		if (request.method === "POST" && operation === "updates") {
			const parsed = parseUpdateBatch(await request.text());
			if (!parsed.ok) return json({ error: parsed.error }, 400);
			const admission = await runtime.admitUpdates(parsed.value);
			const activity = await runtime.outboxActivity();
			return json({ ok: true, ...admission, ...activity });
		}
		if (request.method === "POST" && operation === "status") {
			const parsed = parseStatus(await request.text());
			if (!parsed.ok) return json({ error: parsed.error }, 400);
			return json({
				ok: true,
				account: await runtime.setStatus(parsed.value.status, parsed.value.reason),
			});
		}
		if (request.method === "POST" && operation === "outbox/poll") {
			const outbox = runtime.outbox;
			if (!outbox) {
				return json({ error: "this iLink account uses inbound relay push" }, 404);
			}
			const body = objectBody(await request.text()) ?? {};
			const waitMs = Math.min(Math.max(Number(body.waitMs ?? 20_000), 0), 25_000);
			const deadline = Date.now() + waitMs;
			for (;;) {
				const item = outbox.poll();
				if (item) {
					return json({ item, ...(await runtime.outboxActivity()) });
				}
				const activity = await runtime.outboxActivity();
				const nowMs = Date.now();
				if (activity.activeTurns === 0) {
					return json({ item: null, ...activity });
				}
				if (activity.nextWakeAt !== null && activity.nextWakeAt > nowMs) {
					return json({ item: null, ...activity });
				}
				const remaining = deadline - nowMs;
				if (remaining <= 0) {
					return json({ item: null, ...activity });
				}
				await outbox.waitForItem(remaining);
			}
		}
		if (request.method === "POST" && operation === "outbox/ack") {
			const outbox = runtime.outbox;
			if (!outbox) {
				return json({ error: "this iLink account uses inbound relay push" }, 404);
			}
			const body = objectBody(await request.text());
			const id = typeof body?.id === "string" ? body.id : "";
			if (!id) return json({ error: "id is required" }, 400);
			const error = typeof body?.error === "string" ? body.error : null;
			const retryable = typeof body?.retryable === "boolean" ? body.retryable : true;
			const settled = outbox.ack(id, error, retryable);
			const activity = await runtime.outboxActivity();
			return json(settled ? { ok: true, ...activity } : { ok: true, ignored: true, ...activity });
		}
		if (request.method === "GET" && operation === "turns") {
			const raw = Number(url.searchParams.get("limit") ?? 20);
			const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 100) : 20;
			const [account, activeTurns, turns] = await Promise.all([
				runtime.account(),
				runtime.activeTurns(),
				runtime.listTurns(limit),
			]);
			return json({ account, activeTurns, turns });
		}
		return json({ error: "not found" }, 404);
	} catch (error) {
		return json({ error: errorMessage(error) }, 500);
	}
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
