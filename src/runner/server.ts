import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { RunnerBriefRequest } from "../durable/runner-brief.ts";
import { createLogger, type Logger } from "../logger.ts";
import {
	RunnerBriefRuntime,
	type RunnerBriefExecutorHandle,
} from "./brief-runtime.ts";
import {
	RunnerError,
	createWorkspace,
	executeOperation,
	type RunnerConfig,
} from "./operations.ts";

export interface RunnerServerConfig extends RunnerConfig {
	port: number;
	token: string;
	pigUrl?: string;
	logger?: Logger;
	briefRuntime?: RunnerBriefExecutorHandle;
}

export interface RunningRunner {
	server: Server;
	port: number;
	close(): Promise<void>;
}

function validateBriefRequest(body: Record<string, unknown>): RunnerBriefRequest {
	const kind = body.kind;
	if (kind !== "review" && kind !== "work") {
		throw new RunnerError(400, "brief.kind must be 'review' or 'work'");
	}
	if (typeof body.briefId !== "string" || !body.briefId.trim()) {
		throw new RunnerError(400, "brief.briefId is required");
	}
	if (typeof body.repo !== "string" || !body.repo.trim()) {
		throw new RunnerError(400, "brief.repo is required");
	}
	if (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0) {
		throw new RunnerError(400, "brief.timeoutMs must be a positive number");
	}
	if (typeof body.maxTurns !== "number" || !Number.isInteger(body.maxTurns) || body.maxTurns <= 0) {
		throw new RunnerError(400, "brief.maxTurns must be a positive integer");
	}
	const model = body.model as Record<string, unknown> | undefined;
	if (!model || typeof model !== "object" || typeof model.id !== "string" || !model.id.trim()) {
		throw new RunnerError(400, "brief.model.id is required");
	}
	return body as unknown as RunnerBriefRequest;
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
	let ownedBriefRuntime: RunnerBriefExecutorHandle | null = null;
	let openingBriefRuntime: Promise<RunnerBriefExecutorHandle> | null = null;
	const getBriefRuntime = async (): Promise<RunnerBriefExecutorHandle> => {
		if (config.briefRuntime) return config.briefRuntime;
		if (ownedBriefRuntime) return ownedBriefRuntime;
		if (!openingBriefRuntime) {
			openingBriefRuntime = RunnerBriefRuntime.open({
				workspaceRoot: config.workspaceRoot,
				pigUrl: config.pigUrl,
				token: config.token,
				logger: config.logger ?? createLogger("info"),
				...(config.remoteUrlForRepo ? { remoteUrlForRepo: config.remoteUrlForRepo } : {}),
			})
				.then((runtime) => {
					ownedBriefRuntime = runtime;
					return runtime;
				})
				.catch((error) => {
					openingBriefRuntime = null;
					throw error;
				});
		}
		return openingBriefRuntime;
	};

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
			if (url.pathname === "/briefs") {
				const brief = validateBriefRequest(body);
				const runtime = await getBriefRuntime();
				const briefId = brief.briefId;
				const onDisconnect = () => {
					if (!response.writableEnded) {
						void runtime.cancelBrief(briefId).catch(() => undefined);
					}
				};
				response.once("close", onDisconnect);
				try {
					const result = await runtime.runBrief(brief);
					if (!response.writableEnded) {
						sendJson(response, 200, result);
					}
				} finally {
					response.off("close", onDisconnect);
				}
				return;
			}
			const cancelMatch = /^\/briefs\/([^/]+)\/cancel$/.exec(url.pathname);
			if (cancelMatch?.[1]) {
				const runtime = await getBriefRuntime();
				sendJson(
					response,
					200,
					await runtime.cancelBrief(decodeURIComponent(cancelMatch[1])),
				);
				return;
			}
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
				close: async () => {
					// Abort active briefs first so long-running `/briefs` requests unblock
					// promptly instead of stalling HTTP server shutdown.
					const runtimeToClose =
						ownedBriefRuntime ?? (openingBriefRuntime ? await openingBriefRuntime.catch(() => null) : null);
					if (runtimeToClose) {
						await runtimeToClose.close().catch(() => undefined);
					}
					await new Promise<void>((done) => {
						server.close(() => done());
						server.closeAllConnections();
					});
				},
			});
		});
	});
}
