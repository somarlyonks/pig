import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AppConfig } from "./config.ts";
import { dispatchIdempotencyKey } from "./dispatch/plan.ts";
import type { PigApp } from "./durable/runtime-types.ts";
import { json } from "./http-api.ts";
import { createSharedApiRouter, type SharedApiHost } from "./http-router.ts";
import type { Logger } from "./logger.ts";

export interface HttpServerOptions {
	config: AppConfig;
	logger: Logger;
	version: string;
	app: PigApp;
}

export interface RunningServer {
	server: Server;
	close(): Promise<void>;
}

function sendJsonError(response: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	response.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(text),
		"cache-control": "no-store",
	});
	response.end(text);
}

function incomingHeaders(request: IncomingMessage): Headers {
	const headers = new Headers();
	for (const [key, value] of Object.entries(request.headers)) {
		if (Array.isArray(value)) {
			for (const entry of value) headers.append(key, entry);
		} else if (value !== undefined) {
			headers.set(key, value);
		}
	}
	return headers;
}

function incomingBodyStream(request: IncomingMessage): ReadableStream<Uint8Array> {
	let onData: ((chunk: Buffer | string) => void) | null = null;
	let onEnd: (() => void) | null = null;
	let onError: ((error: Error) => void) | null = null;
	const cleanup = () => {
		if (onData) request.off("data", onData);
		if (onEnd) request.off("end", onEnd);
		if (onError) request.off("error", onError);
		onData = onEnd = onError = null;
	};
	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				onData = (chunk) => {
					request.pause();
					const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					controller.enqueue(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
				};
				onEnd = () => {
					cleanup();
					controller.close();
				};
				onError = (error) => {
					cleanup();
					controller.error(error);
				};
				request.on("data", onData);
				request.pause();
				request.once("end", onEnd);
				request.once("error", onError);
			},
			pull() {
				request.resume();
			},
			cancel() {
				cleanup();
				// Drain unread bytes so Node can finish writing a 401/413 response and return the socket to idle.
				request.resume();
			},
		},
		{ highWaterMark: 0 },
	);
}

function incomingMessageToRequest(request: IncomingMessage): Request {
	const method = request.method ?? "GET";
	const url = new URL(request.url ?? "/", "http://localhost");
	const headers = incomingHeaders(request);
	if (method === "GET" || method === "HEAD") {
		return new Request(url, { method, headers });
	}
	return new Request(url, {
		method,
		headers,
		body: incomingBodyStream(request),
		duplex: "half",
	} as RequestInit);
}

async function writeFetchResponse(
	response: ServerResponse,
	fetchResponse: Response,
): Promise<void> {
	const body = Buffer.from(await fetchResponse.arrayBuffer());
	const headers: Record<string, string> = {};
	fetchResponse.headers.forEach((value, key) => {
		headers[key] = value;
	});
	headers["cache-control"] = headers["cache-control"] ?? "no-store";
	headers["content-length"] = String(body.byteLength);
	response.writeHead(fetchResponse.status, headers);
	response.end(body);
}

function createNodeApiHost(options: HttpServerOptions, startedAt: number): SharedApiHost {
	return {
		adminToken: options.config.adminToken,
		webhookSecret: options.config.webhookSecret,
		workerVersion: options.version,
		health: async () => ({
			ok: true,
			uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
			activeJobs: await options.app.activeJobs(),
		}),
		root: () => ({
			name: "PiG",
			version: options.version,
			description: "Pi-durable In GitHub",
		}),
		dispatch: async (input) => {
			const result = await options.app.dispatch(input);
			return json(result.body, result.status);
		},
		getJobByDispatchKey: async (dispatchKey) => {
			const detail = await options.app.getJobByCommandKey(dispatchIdempotencyKey(dispatchKey));
			return detail ? json(detail) : json({ error: "job not found" }, 404);
		},
		listJobs: async (repo, limit) => json({ jobs: await options.app.listJobs(repo, limit) }),
		getJob: async (id) => {
			const detail = await options.app.getJob(id);
			return detail ? json(detail) : json({ error: "job not found" }, 404);
		},
		admitWebhook: async (webhook) => {
			const result = await options.app.admit(webhook);
			return json(result.body, result.status);
		},
		onInvalidWebhookSignature: (delivery) => {
			options.logger.warn("Rejected webhook with an invalid signature", {
				delivery: delivery ?? undefined,
			});
		},
	};
}

export function startHttpServer(options: HttpServerOptions): Promise<RunningServer> {
	const startedAt = Date.now();
	const logger = options.logger;
	const routeRequest = createSharedApiRouter(createNodeApiHost(options, startedAt));

	async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const fetchRequest = incomingMessageToRequest(request);
		let fetchResponse: Response;
		try {
			fetchResponse = await routeRequest(fetchRequest);
		} finally {
			// Release any unread body so Node resumes the socket and drains it for keep-alive reuse.
			if (fetchRequest.body && !fetchRequest.body.locked) {
				void fetchRequest.body.cancel().catch(() => {});
			}
		}
		await writeFetchResponse(response, fetchResponse);
	}

	const server = createServer((request, response) => {
		const requestStarted = Date.now();
		response.on("finish", () => {
			logger.debug("HTTP request", {
				method: request.method,
				path: new URL(request.url ?? "/", "http://localhost").pathname,
				status: response.statusCode,
				ms: Date.now() - requestStarted,
			});
		});

		void handleRequest(request, response).catch((error) => {
			logger.error("HTTP request failed", { method: request.method, url: request.url, error });
			if (!response.headersSent) {
				sendJsonError(response, 500, { error: "internal server error" });
			} else {
				response.destroy();
			}
		});
	});

	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.config.port, "0.0.0.0", () => {
			server.off("error", reject);
			logger.info("HTTP server listening", {
				port: options.config.port,
				webhookPath: "/api/github/webhooks",
			});
			resolve({
				server,
				close: () =>
					new Promise<void>((closeResolve) => {
						server.close(() => closeResolve());
						server.closeIdleConnections();
					}),
			});
		});
	});
}
