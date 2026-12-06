import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
	RunnerError,
	createWorkspace,
	executeOperation,
	type RunnerConfig,
} from "./operations.ts";

export interface RunnerServerConfig extends RunnerConfig {
	port: number;
	token: string;
}

export interface RunningRunner {
	server: Server;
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

async function readJson(
	request: IncomingMessage,
	limit = 5 * 1024 * 1024,
): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > limit) throw new RunnerError(413, "Body too large");
		chunks.push(buffer);
	}
	if (chunks.length === 0) return {};
	try {
		const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new RunnerError(400, "Body must be a JSON object");
		}
		return value as Record<string, unknown>;
	} catch (error) {
		if (error instanceof RunnerError) throw error;
		throw new RunnerError(400, "Body must be JSON");
	}
}

/** Inbound transport: PiG calls the runner. Used when the runner has a reachable HTTPS endpoint. */
export function startRunnerServer(config: RunnerServerConfig): Promise<RunningRunner> {
	const server = createServer((request, response) => {
		void (async () => {
			const url = new URL(request.url ?? "/", "http://localhost");
			if (request.method === "GET" && url.pathname === "/healthz") {
				sendJson(response, 200, { ok: true, transport: "inbound" });
				return;
			}
			if (request.headers.authorization !== `Bearer ${config.token}`) {
				sendJson(response, 401, { error: "unauthorized" });
				return;
			}
			if (request.method !== "POST") {
				sendJson(response, 405, { error: "method not allowed" });
				return;
			}
			const body = await readJson(request);
			if (url.pathname === "/workspaces") {
				sendJson(response, 200, await createWorkspace(config, body));
				return;
			}
			const match = /^\/workspaces\/([^/]+)\/([a-z-]+)$/.exec(url.pathname);
			if (!match?.[1] || !match[2]) {
				sendJson(response, 404, { error: "not found" });
				return;
			}
			sendJson(
				response,
				200,
				await executeOperation(config, decodeURIComponent(match[1]), match[2], body),
			);
		})().catch((error) => {
			if (response.headersSent) {
				response.destroy();
				return;
			}
			const status = error instanceof RunnerError ? error.status : 500;
			sendJson(response, status, {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	});

	return new Promise((resolvePromise, reject) => {
		server.once("error", reject);
		server.listen(config.port, "0.0.0.0", () => {
			server.off("error", reject);
			const address = server.address();
			resolvePromise({
				server,
				port: typeof address === "object" && address !== null ? address.port : config.port,
				close: () =>
					new Promise<void>((done) => {
						server.close(() => done());
						server.closeIdleConnections();
					}),
			});
		});
	});
}
