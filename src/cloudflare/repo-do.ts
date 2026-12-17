import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createGitHubClients } from "../github/app.ts";
import {
	createCloudflareCodingRuntime,
} from "../durable/cloudflare-coding-runtime.ts";
import {
	createOrchestrationRuntime,
	type DurableRuntime,
} from "../durable/orchestration-runtime.ts";
import { dispatchIdempotencyKey, type DispatchPlanInput } from "../dispatch/plan.ts";
import { RemoteRunnerClient, type RunnerTransport } from "../durable/remote-runner.ts";
import {
	OutboundRunnerClient,
	RunnerBridge,
	RunnerCallDoc,
	RunnerCallQueueDoc,
	emptyRunnerCall,
	staleCall,
	staleQueuedCalls,
	takeNextCallForDispatch,
	type RunnerCall,
	type RunnerCallDocValue,
} from "../durable/outbound-runner.ts";
import { cloudflareConfig } from "./config.ts";
import { AlarmScheduler, RECOVERY_ALARM_MS, openDoStorage, seedProviderEnv } from "./do-host.ts";
import type { CloudflareEnv } from "./env.ts";
import { createConsoleLogger } from "./logger.ts";

const RUNNER_WS_TAG = "runner";
const WS_READY_STATE_OPEN = 1;

export class RepoDurableObject extends DurableObject<CloudflareEnv> {
	#runtime: DurableRuntime | null = null;
	#runnerBridge: RunnerBridge | null = null;
	#alarms: AlarmScheduler;
	#dispatchQueue: Promise<void> = Promise.resolve();
	#dispatchSocketCursor = 0;

	constructor(ctx: DurableObjectState, env: CloudflareEnv) {
		super(ctx, env);
		this.#alarms = new AlarmScheduler(ctx.storage, "PiG", RECOVERY_ALARM_MS);
		// Answer keepalive pings at the Cloudflare edge without waking the DO.
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		void ctx.blockConcurrencyWhile(() => this.#initialize());
	}

	async #initialize(): Promise<void> {
		const logger = createConsoleLogger("info");
		const config = cloudflareConfig(this.env);
		const clients = createGitHubClients(config, logger);
		seedProviderEnv(this.env);
		const runnerUrl = this.env.PIG_RUNNER_URL?.trim();
		const runnerToken = this.env.PIG_RUNNER_TOKEN?.trim();
		const wantsOutbound =
			(this.env.PIG_RUNNER_TRANSPORT ?? "").trim().toLowerCase() === "outbound";
		// An outbound runner needs the token (it authenticates the polls) but has no
		// URL to call; an inbound one needs both, because PiG calls it.
		if (wantsOutbound) {
			if (!runnerToken) {
				throw new Error("PIG_RUNNER_TRANSPORT=outbound needs PIG_RUNNER_TOKEN");
			}
		} else if ((runnerUrl && !runnerToken) || (!runnerUrl && runnerToken)) {
			throw new Error("Set both PIG_RUNNER_URL and PIG_RUNNER_TOKEN, or neither");
		}
		// Pending calls live in the Harness storage, not in this instance's
		// memory: a replacement instance has to know which calls were already handed out.
		// Short-lived GitHub installation tokens stay in memory only and are never
		// persisted at rest in Durable Object SQLite.
		const ephemeralSecrets = new Map<string, { gitToken?: string; token?: string }>();
		const bridge = new RunnerBridge({
			now: () => Date.now(),
			persist: async (call: RunnerCall) => {
				const persistedArgs = JSON.parse(JSON.stringify(call.args ?? {})) as Record<
					string,
					unknown
				>;
				const secrets: { gitToken?: string; token?: string } = {};
				if (typeof persistedArgs.gitToken === "string" && persistedArgs.gitToken) {
					secrets.gitToken = persistedArgs.gitToken;
					persistedArgs.gitToken = "";
				}
				if (typeof persistedArgs.token === "string" && persistedArgs.token) {
					secrets.token = persistedArgs.token;
					persistedArgs.token = "";
				}
				if (secrets.gitToken !== undefined || secrets.token !== undefined) {
					ephemeralSecrets.set(call.id, secrets);
				}
				const harness = this.#requireRuntime().harness;
				await harness.commit(async (tx) => {
					const doc = await tx.doc(RunnerCallQueueDoc);
					const current = JSON.parse(JSON.stringify(doc.calls ?? {})) as Record<
						string,
						RunnerCallDocValue
					>;
					current[call.id] = {
						callId: call.id,
						operation: call.operation,
						workspaceId: call.workspaceId,
						args: persistedArgs as never,
						createdAt: Date.now(),
						deliveredAt: null,
					};
					doc.calls = current;
					return undefined;
				}, BACKGROUND_CONTEXT);
			},
			clear: async (callId: string) => {
				ephemeralSecrets.delete(callId);
				const harness = this.#requireRuntime().harness;
				await harness.commit(async (tx) => {
					const doc = await tx.doc(RunnerCallQueueDoc);
					if (!(callId in doc.calls)) return undefined;
					const next = JSON.parse(JSON.stringify(doc.calls ?? {})) as Record<
						string,
						RunnerCallDocValue
					>;
					delete next[callId];
					doc.calls = next;
					return undefined;
				}, BACKGROUND_CONTEXT);
			},
			claim: async (): Promise<RunnerCall | null> => {
				const harness = this.#requireRuntime().harness;
				const claimed = await harness.commit(async (tx) => {
					const doc = await tx.doc(RunnerCallQueueDoc);
					const call = takeNextCallForDispatch(doc);
					if (!call) return null;
					const next = JSON.parse(JSON.stringify(doc.calls ?? {})) as Record<
						string,
						RunnerCallDocValue
					>;
					const existing = next[call.id];
					if (!existing) return null;
					next[call.id] = {
						...existing,
						deliveredAt: Date.now(),
					};
					doc.calls = next;
					return call;
				}, BACKGROUND_CONTEXT);
				if (!claimed) return null;
				const secrets = ephemeralSecrets.get(claimed.id);
				if (secrets) {
					ephemeralSecrets.delete(claimed.id);
					if (secrets.gitToken !== undefined) claimed.args.gitToken = secrets.gitToken;
					if (secrets.token !== undefined) claimed.args.token = secrets.token;
				}
				return claimed;
			},
			onCallPersisted: () => {
				void this.#dispatchPendingToWebSocket();
			},
		});
		const runner: RunnerTransport | null =
			!wantsOutbound && runnerUrl && runnerToken
				? new RemoteRunnerClient({ baseUrl: runnerUrl, token: runnerToken })
				: wantsOutbound
					? new OutboundRunnerClient(bridge)
					: null;
		this.#runnerBridge = wantsOutbound ? bridge : null;
		const storage = await openDoStorage(this.ctx, config.tablePrefix);
		const runtime = runner
			? await createCloudflareCodingRuntime({
					storage,
					config,
					clients,
					logger,
					runner,
					recoveryMs: RECOVERY_ALARM_MS,
					onWake: this.#alarms.onWake,
				})
			: await createOrchestrationRuntime({
					storage,
					config,
					clients,
					logger,
					recoveryMs: RECOVERY_ALARM_MS,
					onWake: this.#alarms.onWake,
				});
		this.#runtime = runtime;
		await this.#dropInheritedRunnerCall();
		void runtime.closed.then((end) => {
			if (end.kind === "failed") {
				this.ctx.abort("PiG harness failed");
			}
		});
		await this.#alarms.arm(runtime.wake());
		runtime.resume();
	}

	/**
	 * A call the previous instance left behind is never dispatched again. An
	 * undelivered one would be safe to send, but the re-run phase creates its own
	 * call, so keeping it could execute the same operation twice.
	 */
	async #dropInheritedRunnerCall(): Promise<void> {
		const harness = this.#requireRuntime().harness;
		const legacyDoc = await harness.snapshot(RunnerCallDoc, BACKGROUND_CONTEXT);
		const queueDoc = await harness.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
		const hasLegacy = Boolean(legacyDoc && !emptyRunnerCall(legacyDoc));
		const staleQueue = staleQueuedCalls(queueDoc ?? null);
		if (!hasLegacy && staleQueue.length === 0) return;

		const pendingLegacy = hasLegacy ? staleCall(legacyDoc ?? null) : null;
		if (pendingLegacy?.delivered) {
			console.warn("Dropping a runner call with an unknown outcome", {
				callId: pendingLegacy.callId,
				operation: pendingLegacy.operation,
			});
		}
		for (const item of staleQueue) {
			if (item.delivered) {
				console.warn("Dropping a runner call with an unknown outcome", {
					callId: item.callId,
					operation: item.operation,
				});
			} else {
				console.info("Dropping an undelivered runner call after DO restart", {
					callId: item.callId,
					operation: item.operation,
				});
			}
		}
		await harness.commit(async (tx) => {
			if (hasLegacy) {
				const value = await tx.doc(RunnerCallDoc);
				value.callId = "";
				value.operation = "";
				value.workspaceId = null;
				value.args = {};
				value.createdAt = 0;
				value.deliveredAt = null;
			}
			if (staleQueue.length > 0) {
				const queue = await tx.doc(RunnerCallQueueDoc);
				queue.calls = {};
			}
			return undefined;
		}, BACKGROUND_CONTEXT);
	}

	#requireRuntime(): DurableRuntime {
		if (!this.#runtime) {
			throw new Error("PiG runtime is not initialized");
		}
		return this.#runtime;
	}

	#openRunnerSockets(): WebSocket[] {
		return this.ctx
			.getWebSockets(RUNNER_WS_TAG)
			.filter((socket) => socket.readyState === WS_READY_STATE_OPEN);
	}

	#dispatchPendingToWebSocket(): Promise<void> {
		const run = async () => {
			const bridge = this.#runnerBridge;
			if (!bridge) return;
			for (;;) {
				const sockets = this.#openRunnerSockets();
				if (sockets.length === 0) return;
				const target = sockets[this.#dispatchSocketCursor % sockets.length];
				this.#dispatchSocketCursor += 1;
				if (!target) return;
				const call = await bridge.poll();
				if (!call) return;
				try {
					target.send(JSON.stringify({ type: "call", call }));
				} catch (error) {
					console.warn("Could not push runner call over WebSocket", {
						callId: call.id,
						operation: call.operation,
						error: error instanceof Error ? error.message : String(error),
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

	override async alarm(): Promise<void> {
		await this.#alarms.setAt(await this.#requireRuntime().nextAlarm(Date.now()));
		this.#requireRuntime().resume();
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
		const runtime = this.#requireRuntime();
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
			if (request.method === "POST" && url.pathname === "/runner/poll") {
				const bridge = this.#runnerBridge;
				if (!bridge) {
					return Response.json({ error: "this PiG does not accept an outbound runner" }, { status: 404 });
				}
				const body = (await request.json().catch(() => ({}))) as { waitMs?: number };
				const waitMs = Math.min(Math.max(Number(body.waitMs ?? 20_000), 0), 25_000);
				const deadline = Date.now() + waitMs;
				for (;;) {
					const call = await bridge.poll();
					if (call) return Response.json({ call });
					const remaining = deadline - Date.now();
					if (remaining <= 0) return Response.json({ call: null });
					// Wait for this instance to persist a call instead of polling a
					// timer, so an idle runner costs the Durable Object nothing.
					await bridge.waitForCall(remaining);
				}
			}
			if (request.method === "POST" && url.pathname === "/runner/complete") {
				const bridge = this.#runnerBridge;
				if (!bridge) {
					return Response.json({ error: "this PiG does not accept an outbound runner" }, { status: 404 });
				}
				const body = (await request.json()) as {
					callId?: unknown;
					result?: unknown;
					error?: unknown;
				};
				const callId = typeof body.callId === "string" ? body.callId : "";
				if (callId === "") {
					return Response.json({ error: "callId is required" }, { status: 400 });
				}
				const error = typeof body.error === "string" ? body.error : null;
				const settled = await bridge.complete(callId, body.result ?? null, error);
				// No waiter means the attempt that asked is gone; the answer is not an
				// error the runner can act on.
				return Response.json(settled ? { ok: true } : { ok: true, ignored: true });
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
				{ error: error instanceof Error ? error.message : String(error) },
				{ status: 500 },
			);
		}
	}
}
