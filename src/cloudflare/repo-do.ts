import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Wake } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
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
	emptyRunnerCall,
	staleCall,
	takeCallForDispatch,
	type RunnerCall,
	type RunnerCallDocValue,
} from "../durable/outbound-runner.ts";
import { cloudflareConfig } from "./config.ts";
import type { CloudflareEnv } from "./env.ts";
import { createConsoleLogger } from "./logger.ts";

const RECOVERY_ALARM_MS = 60_000;

export class RepoDurableObject extends DurableObject<CloudflareEnv> {
	#runtime: DurableRuntime | null = null;
	#runnerBridge: RunnerBridge | null = null;
	#alarmQueue: Promise<void> = Promise.resolve();

	constructor(ctx: DurableObjectState, env: CloudflareEnv) {
		super(ctx, env);
		void ctx.blockConcurrencyWhile(() => this.#initialize());
	}

	async #initialize(): Promise<void> {
		const logger = createConsoleLogger("info");
		const config = cloudflareConfig(this.env);
		const clients = createGitHubClients(config, logger);
		for (const key of [
			"ANTHROPIC_API_KEY",
			"OPENAI_API_KEY",
			"DEEPSEEK_API_KEY",
			"GEMINI_API_KEY",
			"OPENROUTER_API_KEY",
		]) {
			const value = (this.env as unknown as Record<string, unknown>)[key];
			if (typeof value === "string" && value !== "") {
				process.env[key] = value;
			}
		}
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
		// The pending call lives in the Harness storage, not in this instance's
		// memory: a replacement instance has to know a call was already handed out.
		const readCall = async (): Promise<RunnerCallDocValue | null> =>
			(await this.#requireRuntime().harness.snapshot(RunnerCallDoc, BACKGROUND_CONTEXT)) ?? null;
		const writeCall = async (value: RunnerCallDocValue | null): Promise<void> => {
			const harness = this.#requireRuntime().harness;
			await harness.commit(async (tx) => {
				const doc = await tx.doc(RunnerCallDoc);
				Object.assign(doc, value ?? {
					callId: "",
					operation: "",
					workspaceId: null,
					args: {},
					createdAt: 0,
					deliveredAt: null,
				} satisfies RunnerCallDocValue);
				return undefined;
			}, BACKGROUND_CONTEXT);
		};
		const bridge = new RunnerBridge({
			now: () => Date.now(),
			persist: async (call: RunnerCall) => {
				await writeCall({
					callId: call.id,
					operation: call.operation,
					workspaceId: call.workspaceId,
					args: call.args as never,
					createdAt: Date.now(),
					deliveredAt: null,
				});
			},
			clear: async (callId: string) => {
				const doc = await readCall();
				if (doc?.callId === callId) await writeCall(null);
			},
			claim: async (): Promise<RunnerCall | null> => {
				const doc = await readCall();
				const call = takeCallForDispatch(doc);
				if (!call || !doc) return null;
				await writeCall({ ...doc, deliveredAt: Date.now() });
				return call;
			},
		});
		const runner: RunnerTransport | null =
			!wantsOutbound && runnerUrl && runnerToken
				? new RemoteRunnerClient({ baseUrl: runnerUrl, token: runnerToken })
				: wantsOutbound
					? new OutboundRunnerClient(bridge)
					: null;
		this.#runnerBridge = wantsOutbound ? bridge : null;
		const storage = await openDurableObjectSqliteStorage(
			this.ctx.storage,
			config.tablePrefix === "" ? {} : { prefix: config.tablePrefix },
		);
		const onWake = (wake: Wake) => {
			void this.#arm(wake).catch((error) => {
				console.error("Could not arm the PiG alarm", error);
			});
		};
		const runtime = runner
			? await createCloudflareCodingRuntime({
					storage,
					config,
					clients,
					logger,
					runner,
					recoveryMs: RECOVERY_ALARM_MS,
					onWake,
				})
			: await createOrchestrationRuntime({
					storage,
					config,
					clients,
					logger,
					recoveryMs: RECOVERY_ALARM_MS,
					onWake,
				});
		this.#runtime = runtime;
		await this.#dropInheritedRunnerCall();
		void runtime.closed.then((end) => {
			if (end.kind === "failed") {
				this.ctx.abort("PiG harness failed");
			}
		});
		await this.#arm(runtime.wake());
		runtime.resume();
	}

	/**
	 * A call the previous instance left behind is never dispatched again. An
	 * undelivered one would be safe to send, but the re-run phase creates its own
	 * call, so keeping it could execute the same operation twice.
	 */
	async #dropInheritedRunnerCall(): Promise<void> {
		const harness = this.#requireRuntime().harness;
		const doc = await harness.snapshot(RunnerCallDoc, BACKGROUND_CONTEXT);
		if (!doc || emptyRunnerCall(doc)) return;
		const pending = staleCall(doc);
		if (pending?.delivered) {
			console.warn("Dropping a runner call with an unknown outcome", {
				callId: pending.callId,
				operation: pending.operation,
			});
		}
		await harness.commit(async (tx) => {
			const value = await tx.doc(RunnerCallDoc);
			value.callId = "";
			value.operation = "";
			value.workspaceId = null;
			value.args = {};
			value.createdAt = 0;
			value.deliveredAt = null;
			return undefined;
		}, BACKGROUND_CONTEXT);
	}

	#requireRuntime(): DurableRuntime {
		if (!this.#runtime) {
			throw new Error("PiG runtime is not initialized");
		}
		return this.#runtime;
	}

	#arm(wake: Wake): Promise<void> {
		const run = async () => {
			const recovery = Date.now() + RECOVERY_ALARM_MS;
			const at =
				wake.active && wake.at !== undefined
					? Math.min(recovery, wake.at)
					: wake.active
						? recovery
						: wake.at;
			if (at === undefined) {
				await this.ctx.storage.deleteAlarm();
			} else {
				await this.ctx.storage.setAlarm(at);
			}
		};
		const next = this.#alarmQueue.then(run, run);
		this.#alarmQueue = next.catch(() => {});
		return next;
	}

	async #refreshAlarm(): Promise<void> {
		const at = await this.#requireRuntime().nextAlarm(Date.now());
		const run = async () => {
			if (at === undefined) {
				await this.ctx.storage.deleteAlarm();
			} else {
				await this.ctx.storage.setAlarm(at);
			}
		};
		const next = this.#alarmQueue.then(run, run);
		this.#alarmQueue = next.catch(() => {});
		await next;
	}

	override async alarm(): Promise<void> {
		await this.#refreshAlarm();
		this.#requireRuntime().resume();
	}

	override async fetch(request: Request): Promise<Response> {
		const runtime = this.#requireRuntime();
		const url = new URL(request.url);
		try {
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
