import { readBoundedRequestBody } from "../bounded-body.ts";
import { json, requireAdminBearer } from "../http-api.ts";
import { createFetchRouter, type RouteDefinition } from "../http-router.ts";
import type { IlinkMediaStore } from "./contracts.ts";
import {
	ILINK_SIGNATURE_HEADER,
	ILINK_TIMESTAMP_HEADER,
	createIlinkRequestHmac,
	validateIlinkRequestHeaders,
} from "./signing.ts";
import {
	ILINK_OPERATION_METHODS,
	type IlinkForwardRequest,
	type IlinkOperation,
} from "./wire.ts";

export type { IlinkForwardRequest, IlinkOperation } from "./wire.ts";

const ACCOUNT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MEDIA_KEY_PATTERN = /^[A-Za-z0-9._-]{1,160}$/;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;

const RELAY_OPERATIONS: readonly Exclude<IlinkOperation, "turns">[] = [
	"state",
	"credentials",
	"updates",
	"status",
	"outbox/poll",
	"outbox/ack",
];

export const ILINK_ROUTE_PREFIX = "/api/ilink/";

export interface IlinkRouteOptions {
	secret: string | undefined;
	adminToken: string | undefined;
	now: () => number;
	media?: IlinkMediaStore;
	forward: (account: string, operation: IlinkOperation, request: IlinkForwardRequest) => Promise<Response>;
}

async function readVerifiedIlinkBody(
	request: Request,
	url: URL,
	secret: string,
	now: number,
	options: { readBody: boolean; maxBytes: number; tooLargeError: string },
): Promise<{ ok: true; buffer: ArrayBuffer } | { ok: false; response: Response }> {
	const headers = validateIlinkRequestHeaders({
		timestamp: request.headers.get(ILINK_TIMESTAMP_HEADER),
		signature: request.headers.get(ILINK_SIGNATURE_HEADER),
		now,
	});
	if (!headers) {
		return { ok: false, response: json({ error: "invalid signature" }, 401) };
	}
	const hmac = createIlinkRequestHmac(secret, {
		method: request.method,
		path: `${url.pathname}${url.search}`,
		timestamp: headers.timestamp,
	});
	let buffer: ArrayBuffer;
	if (options.readBody) {
		const bodyResult = await readBoundedRequestBody(request, options.maxBytes, {
			onChunk: (chunk) => hmac.update(chunk),
		});
		if (!bodyResult.ok) return { ok: false, response: json({ error: options.tooLargeError }, 413) };
		buffer = bodyResult.buffer;
	} else {
		buffer = new ArrayBuffer(0);
	}
	if (!hmac.verify(headers.signatureHex)) {
		return { ok: false, response: json({ error: "invalid signature" }, 401) };
	}
	return { ok: true, buffer };
}

function validAccount(account: string | undefined): string | null {
	return account && ACCOUNT_PATTERN.test(account) ? account : null;
}

async function handleMediaRoute(
	request: Request,
	url: URL,
	rawAccount: string | undefined,
	mediaKey: string,
	secret: string,
	now: number,
	media: IlinkMediaStore | undefined,
): Promise<Response> {
	const account = validAccount(rawAccount);
	if (!account) return json({ error: "not found" }, 404);
	if (!media) return json({ error: "media store is not configured" }, 404);
	if (!MEDIA_KEY_PATTERN.test(mediaKey)) return json({ error: "invalid media key" }, 400);

	const verified = await readVerifiedIlinkBody(request, url, secret, now, {
		readBody: request.method === "PUT",
		maxBytes: MAX_MEDIA_BYTES,
		tooLargeError: "media too large",
	});
	if (!verified.ok) return verified.response;
	const { buffer } = verified;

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

async function handleTurnsRoute(
	request: Request,
	url: URL,
	rawAccount: string | undefined,
	options: IlinkRouteOptions,
): Promise<Response> {
	const account = validAccount(rawAccount);
	if (!account) return json({ error: "not found" }, 404);
	const denied = await requireAdminBearer(request, options.adminToken);
	if (denied) return denied;
	return options.forward(account, "turns", {
		method: ILINK_OPERATION_METHODS.turns,
		query: { limit: url.searchParams.get("limit") ?? "20" },
	});
}

async function handleRelayOperationRoute(
	request: Request,
	url: URL,
	rawAccount: string | undefined,
	operation: Exclude<IlinkOperation, "turns">,
	secret: string,
	options: IlinkRouteOptions,
): Promise<Response> {
	const account = validAccount(rawAccount);
	if (!account) return json({ error: "not found" }, 404);
	const verified = await readVerifiedIlinkBody(request, url, secret, options.now(), {
		readBody: true,
		maxBytes: MAX_BODY_BYTES,
		tooLargeError: "body too large",
	});
	if (!verified.ok) return verified.response;
	const body = new TextDecoder().decode(verified.buffer);
	return options.forward(account, operation, {
		method: request.method,
		...(body === "" ? {} : { body }),
	});
}

function createIlinkRoutes(options: IlinkRouteOptions, secret: string): RouteDefinition[] {
	return [
		{
			path: `${ILINK_ROUTE_PREFIX}:account/media/:mediaKey`,
			methods: ["GET", "PUT"],
			handler: ({ request, url, params }) =>
				handleMediaRoute(
					request,
					url,
					params.account,
					params.mediaKey ?? "",
					secret,
					options.now(),
					options.media,
				),
		},
		{
			path: `${ILINK_ROUTE_PREFIX}:account/turns`,
			methods: [ILINK_OPERATION_METHODS.turns],
			handler: ({ request, url, params }) => handleTurnsRoute(request, url, params.account, options),
		},
		...RELAY_OPERATIONS.map(
			(operation): RouteDefinition => ({
				path: `${ILINK_ROUTE_PREFIX}:account/${operation}`,
				methods: [ILINK_OPERATION_METHODS[operation]],
				handler: ({ request, url, params }) =>
					handleRelayOperationRoute(request, url, params.account, operation, secret, options),
			}),
		),
	];
}

/**
 * Edge routing for `/api/ilink/<account>/<operation>`. Relay calls are verified
 * from the raw body before anything is parsed; media blobs go straight to R2
 * without entering the Durable Object.
 */
export async function routeIlinkRequest(
	request: Request,
	_url: URL,
	options: IlinkRouteOptions,
): Promise<Response> {
	if (!options.secret) return json({ error: "not found" }, 404);
	return createFetchRouter(createIlinkRoutes(options, options.secret))(request);
}
