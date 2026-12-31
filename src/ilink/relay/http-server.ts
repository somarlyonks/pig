import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { errorMessage } from "../../error-text.ts";
import { asRecord } from "../../json.ts";
import type { Logger } from "../../logger.ts";
import type { IlinkOutboxItem } from "../sender.ts";
import {
	ILINK_SIGNATURE_HEADER,
	ILINK_TIMESTAMP_HEADER,
	hasValidIlinkRequestHeaders,
	verifyIlinkRequest,
} from "../signing.ts";
import { RelayDeliveryError, type RelayStatus } from "./session-state.ts";

export const MAX_RELAY_HTTP_BODY_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 4_000;

export class RelayHttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "RelayHttpError";
		this.status = status;
	}
}

export interface RelayHttpHandlerOptions {
	secret: string;
	logger: Logger;
	now?: () => number;
	status: () => RelayStatus;
	ensureStateLoaded: () => Promise<void>;
	deliverOutboxItem: (item: IlinkOutboxItem) => Promise<void>;
}

export interface RelayHttpServerOptions extends RelayHttpHandlerOptions {
	port: number;
	host?: string;
}

export interface RunningRelayHttpServer {
	port: number;
	close(): Promise<void>;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	response.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(text),
	});
	response.end(text);
}

function headerValue(value: string | string[] | undefined): string | null {
	if (typeof value === "string") return value;
	return null;
}

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > MAX_RELAY_HTTP_BODY_BYTES) throw new RelayHttpError(413, "request body too large");
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function parseObject(text: string): Record<string, unknown> {
	try {
		const record = asRecord(JSON.parse(text));
		if (record) return record;
	} catch {
		// fall through
	}
	throw new RelayHttpError(400, "JSON object required");
}

function requiredString(body: Record<string, unknown>, key: string, max: number): string {
	const value = body[key];
	if (typeof value !== "string" || value === "" || value.length > max) {
		throw new RelayHttpError(400, `${key} is required`);
	}
	return value;
}

function mapDeliveryErrorToHttpStatus(error: RelayDeliveryError): number {
	switch (error.reason) {
		case "not_active":
		case "session_expired":
			return 503;
		case "upstream_failed":
			return 502;
	}
}

export function createRelayRequestHandler(
	options: RelayHttpHandlerOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
	const now = options.now ?? (() => Date.now());

	async function handleInboundHttp(path: string, body: Record<string, unknown>): Promise<unknown> {
		try {
			await options.ensureStateLoaded();
		} catch (error) {
			throw new RelayHttpError(503, `could not load iLink state: ${errorMessage(error)}`);
		}
		const peerId = requiredString(body, "peerId", 200);
		const contextToken = requiredString(body, "contextToken", 4096);
		const item: IlinkOutboxItem =
			path === "/send"
				? {
						id: "http",
						kind: "text",
						delivery: {
							peerId,
							contextToken,
							text: requiredString(body, "text", MAX_TEXT_LENGTH),
							clientId: requiredString(body, "clientId", 200),
						},
					}
				: {
						id: "http",
						kind: "typing",
						update: { peerId, contextToken, typing: body.typing === true },
					};
		try {
			await options.deliverOutboxItem(item);
		} catch (error) {
			if (error instanceof RelayDeliveryError) {
				throw new RelayHttpError(mapDeliveryErrorToHttpStatus(error), error.message);
			}
			throw error;
		}
		return { ok: true };
	}

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const path = request.url ?? "/";
		if (request.method === "GET" && path === "/healthz") {
			sendJson(response, 200, { ok: true, ...options.status() });
			return;
		}
		if (request.method !== "POST" || (path !== "/send" && path !== "/typing")) {
			throw new RelayHttpError(404, "not found");
		}
		const timestamp = headerValue(request.headers[ILINK_TIMESTAMP_HEADER]);
		const signature = headerValue(request.headers[ILINK_SIGNATURE_HEADER]);
		const requestNow = now();
		if (!hasValidIlinkRequestHeaders({ timestamp, signature, now: requestNow })) {
			throw new RelayHttpError(401, "invalid signature");
		}
		const text = await readBody(request);
		const verified = await verifyIlinkRequest(options.secret, {
			method: "POST",
			path,
			body: text,
			timestamp,
			signature,
			now: requestNow,
		});
		if (!verified) throw new RelayHttpError(401, "invalid signature");
		sendJson(response, 200, await handleInboundHttp(path, parseObject(text)));
	}

	return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		try {
			await handle(request, response);
		} catch (error) {
			const statusCode = error instanceof RelayHttpError ? error.status : 500;
			if (statusCode >= 500) {
				options.logger.warn("Relay request failed", { error: errorMessage(error) });
			}
			if (!response.headersSent) {
				sendJson(response, statusCode, { error: errorMessage(error) });
			}
		}
	};
}

export async function startRelayHttpServer(
	options: RelayHttpServerOptions,
): Promise<RunningRelayHttpServer> {
	const onRequest = createRelayRequestHandler(options);
	const server = createServer((request, response) => {
		void onRequest(request, response);
	});
	const listenPort = options.port;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(listenPort, options.host ?? "0.0.0.0", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : listenPort;
	return {
		port,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
