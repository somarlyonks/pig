import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createGitHubClients } from "../github/app.ts";
import {
	createCloudflareRuntime,
	type CloudflareRuntime,
} from "../durable/cloudflare-runtime.ts";
import { dispatchIdempotencyKey, type DispatchPlanInput } from "../dispatch/plan.ts";
import {
	OutboundRunnerClient,
	RunnerBridge,
	RunnerCallQueueDoc,
	staleQueuedCalls,
} from "../durable/outbound-runner.ts";
import { cloudflareConfig } from "./config.ts";
import {
	DoRuntimeHost,
	RECOVERY_ALARM_MS,
	openDoStorage,
	type AlarmScheduler,
} from "./do-host.ts";
import type { CloudflareEnv } from "./env.ts";
import { createConsoleLogger } from "../logger.ts";
import { openDoModels } from "./models.ts";
import { createDurableRunnerBridge } from "./runner-bridge.ts";
import { handleRunnerComplete } from "./runner-complete.ts";
import { errorMessage } from "../error-text.ts";

const RUNNER_WS_TAG = "runner";
const WS_READY_STATE_OPEN = 1;

interface StaleRunnerCall {
	callId: string;
	operation: string;
	delivered: boolean;
}

function reportStaleCall(call: StaleRunnerCall): void {
	if (call.delivered) {
		console.warn("Dropping a runner call with an unknown outcome", {
			callId: call.callId,
			operation: call.operation,
		});
		return;
	}
	console.info("Dropping an undelivered runner call after DO restart", {
		callId: call.callId,
		operation: call.operation,
	});
}

export class RepoDurableObject extends DurableObject<CloudflareEnv> {
	readonly #host: DoRuntimeHost<CloudflareRuntime>;
	#runnerBridge: RunnerBridge | null = null;
	#dispatchQueue: Promise<void> = Promise.resolve();

	constructor(ctx: DurableObjectState, env: CloudflareEnv) {
		super(ctx, env);
		// Answer keepalive pings at the Cloudflare edge without waking the DO.
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		this.#host = new DoRuntimeHost({
			ctx,
			label: "PiG",
			recoveryMs: RECOVERY_ALARM_MS,
			initialize: (alarms) => this.#initialize(alarms),
		});
	}

	async #initialize(alarms: AlarmScheduler): Promise<CloudflareRuntime> {
		const logger = createConsoleLogger("info");
		const config = cloudflareConfig(this.env);
		const clients = createGitHubClients(config, logger);
		const models = openDoModels(this.env);
		// The runner opens the connection to this Worker; the presence of its token
		// is the only switch between full mode and orchestration-only mode.
		const runnerToken = this.env.PIG_RUNNER_TOKEN?.trim();
		const bridge = runnerToken
			? createDurableRunnerBridge({
					getHarness: () => this.#host.requireRuntime().harness,
					onCallPersisted: () => {
						void this.#dispatchPendingToWebSocket();
					},
				})
			: null;
		const runner = bridge ? new OutboundRunnerClient(bridge) : null;
		this.#runnerBridge = bridge;
		const storage = await openDoStorage(this.ctx, config.tablePrefix);
		const runtime = await createCloudflareRuntime({
			storage,
			config,
			clients,
			logger,
			models,
			...(runner ? { runner } : {}),
			recoveryMs: RECOVERY_ALARM_MS,
			onWake: alarms.onWake,
		});
		await this.#dropInheritedRunnerCall(runtime);
		return runtime;
	}

	/**
	 * A call the previous instance left behind is never dispatched again. An
	 * undelivered one would be safe to send, but the re-run phase creates its own
	 * call, so keeping it could execute the same operation twice. Inherited calls
	 * are reported once, then cleared, so a loss stays visible without warning on
	 * every restart.
	 */
	async #dropInheritedRunnerCall(runtime: CloudflareRuntime): Promise<void> {
		const harness = runtime.harness;
		const queueDoc = await harness.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
		const staleQueue = staleQueuedCalls(queueDoc ?? null);
		if (staleQueue.length === 0) return;

		for (const item of staleQueue) reportStaleCall(item);
		await harness.commit(async (tx) => {
			const queue = await tx.doc(RunnerCallQueueDoc);
			queue.calls = {};
			return undefined;
		}, BACKGROUND_CONTEXT);
	}

	#openRunnerSocket(): WebSocket | null {
		return (
			this.ctx
				.getWebSockets(RUNNER_WS_TAG)
				.find((socket) => socket.readyState === WS_READY_STATE_OPEN) ?? null
		);
	}

	#dispatchPendingToWebSocket(): Promise<void> {
		const run = async () => {
			const bridge = this.#runnerBridge;
			if (!bridge) return;
			for (;;) {
				const target = this.#openRunnerSocket();
				if (!target) return;
				const call = await bridge.claimNextCall();
				if (!call) return;
				try {
					target.send(JSON.stringify({ type: "call", call }));
				} catch (error) {
					console.warn("Could not push runner call over WebSocket", {
						callId: call.id,
						operation: call.operation,
						error: errorMessage(error),
					});
					try {
						target.close(1011, "send failed");
					} catch {
						// ignore
					}
					return;
				}
			}
		};
		const next = this.#dispatchQueue.then(run, run);
		this.#dispatchQueue = next.catch(() => {});
		return next;
	}

	override alarm(): Promise<void> {
		return this.#host.alarm();
	}

	override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (message === "ping") {
			ws.send("pong");
		}
	}

	override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		try {
			ws.close(code, reason);
		} catch {
			// already closed
		}
	}

	override async webSocketError(ws: WebSocket): Promise<void> {
		try {
			ws.close(1011, "error");
		} catch {
			// already closed
		}
	}

	override async fetch(request: Request): Promise<Response> {
		const runtime = this.#host.requireRuntime();
		const url = new URL(request.url);
		try {
			if (request.method === "GET" && url.pathname === "/runner/connect") {
				if (!this.#runnerBridge) {
					return Response.json(
						{ error: "this PiG does not accept an outbound runner" },
						{ status: 404 },
					);
				}
				if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
					return Response.json({ error: "expected WebSocket upgrade" }, { status: 426 });
				}
				const pair = new WebSocketPair();
				const client = pair[0];
				const server = pair[1];
				const previous = this.ctx.getWebSockets(RUNNER_WS_TAG);
				this.ctx.acceptWebSocket(server, [RUNNER_WS_TAG]);
				for (const old of previous) {
					if (old === server) continue;
					try {
						old.close(1000, "superseded");
					} catch {
						// ignore
					}
				}
				void this.#dispatchPendingToWebSocket();
				return new Response(null, { status: 101, webSocket: client });
			}
			if (request.method === "POST" && url.pathname === "/admit") {
				const input = (await request.json()) as {
					event: string;
					deliveryId: string;
					payload: unknown;
				};
				const result = await runtime.admit(input);
				return Response.json(result.body, { status: result.status });
			}
			if (request.method === "POST" && url.pathname === "/runner/complete") {
				return handleRunnerComplete(request, this.#runnerBridge);
			}
			if (request.method === "POST" && url.pathname === "/dispatch") {
				const input = (await request.json()) as DispatchPlanInput;
				const result = await runtime.dispatch(input);
				return Response.json(result.body, { status: result.status });
			}
			if (request.method === "GET" && url.pathname === "/job-key") {
				const key = url.searchParams.get("key");
				if (!key) {
					return Response.json({ error: "key is required" }, { status: 400 });
				}
				const detail = await runtime.getJobByCommandKey(dispatchIdempotencyKey(key));
				return detail
					? Response.json(detail)
					: Response.json({ error: "job not found" }, { status: 404 });
			}
			if (request.method === "GET" && url.pathname === "/jobs") {
				const repo = url.searchParams.get("repo");
				if (!repo) return Response.json({ error: "repo is required" }, { status: 400 });
				const rawLimit = Number(url.searchParams.get("limit") ?? 20);
				const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 20;
				return Response.json({ jobs: await runtime.listJobs(repo, limit) });
			}
			if (request.method === "GET" && url.pathname === "/job") {
				const repo = url.searchParams.get("repo");
				const id = url.searchParams.get("id");
				if (!repo || !id) {
					return Response.json({ error: "repo and id are required" }, { status: 400 });
				}
				const detail = await runtime.getJob(id, repo);
				return detail
					? Response.json(detail)
					: Response.json({ error: "job not found" }, { status: 404 });
			}
			if (request.method === "GET" && url.pathname === "/health") {
				return Response.json({ ok: true, activeJobs: await runtime.activeJobs() });
			}
			return Response.json({ error: "not found" }, { status: 404 });
		} catch (error) {
			return Response.json(
				{ error: errorMessage(error) },
				{ status: 500 },
			);
		}
	}
}
