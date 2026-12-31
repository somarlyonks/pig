import { DurableObject } from "cloudflare:workers";
import { dispatchRepository, type DispatchPlanInput } from "../dispatch/plan.ts";
import type { IlinkGitHubBridge } from "../ilink/github-tools.ts";
import { handleIlinkDoRequest } from "../ilink/http.ts";
import { createIlinkRuntime, type IlinkRuntime } from "../ilink/runtime.ts";
import { OutboundRelaySender, OutboxBridge, RelaySender } from "../ilink/sender.ts";
import { repoKey } from "../repositories.ts";
import { createIlinkWebTools, resolveWebToolsOptions } from "../ilink/web-tools.ts";
import {
	AlarmScheduler,
	RECOVERY_ALARM_MS,
	openDoStorage,
	r2MediaStore,
} from "./do-host.ts";
import type { CloudflareEnv } from "./env.ts";
import { cloudflareIlinkConfig } from "./ilink-config.ts";
import { createConsoleLogger } from "../logger.ts";
import { openDoModels } from "./models.ts";

/**
 * One WeChat iLink account owns one `pi-durable` SQLite storage inside this
 * Durable Object. Shares the Worker's model gateway, alarm scheduling, and
 * direct internal access to `RepoDurableObject` for cross-channel GitHub tasks.
 */
export class IlinkDurableObject extends DurableObject<CloudflareEnv> {
	#runtime: IlinkRuntime | null = null;
	#alarms: AlarmScheduler;

	constructor(ctx: DurableObjectState, env: CloudflareEnv) {
		super(ctx, env);
		this.#alarms = new AlarmScheduler(ctx.storage, "iLink", RECOVERY_ALARM_MS);
		void ctx.blockConcurrencyWhile(() => this.#initialize());
	}

	#createGitHubBridge(actor: string): IlinkGitHubBridge {
		const repos = this.env.REPOS;
		const stubFor = (repo: string) => repos.get(repos.idFromName(repoKey(repo)));
		return {
			actor,
			listJobs: async (repo, limit) => {
				const response = await stubFor(repo).fetch(
					`https://pig-do/jobs?repo=${encodeURIComponent(repo)}&limit=${encodeURIComponent(String(limit))}`,
				);
				return response.json();
			},
			dispatch: async (input: DispatchPlanInput) => {
				const repo = dispatchRepository(input.params);
				if (!repo) {
					return { status: 400, body: { error: "params.repo must be owner/name" } };
				}
				const response = await stubFor(repo).fetch("https://pig-do/dispatch", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(input),
				});
				const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
				return { status: response.status, body };
			},
		};
	}

	async #initialize(): Promise<void> {
		const logger = createConsoleLogger("info");
		const config = cloudflareIlinkConfig(this.env);
		const models = openDoModels(this.env);
		const storage = await openDoStorage(this.ctx, config.tablePrefix);
		const outbox = config.relayUrl === null ? new OutboxBridge() : null;
		const sender = outbox
			? new OutboundRelaySender(outbox)
			: new RelaySender({
					relayUrl: config.relayUrl!,
					secret: config.secret,
					fetch: (input, init) => fetch(input, init),
				});
		const githubBridge =
			config.githubActor && this.env.REPOS ? this.#createGitHubBridge(config.githubActor) : null;
		const media = this.env.ILINK_MEDIA ? r2MediaStore(this.env.ILINK_MEDIA) : null;
		const webTools = resolveWebToolsOptions(
			{ deepseekApiKey: config.deepseekApiKey, exaApiKey: config.exaApiKey },
			{ fetch: (input, init) => fetch(input, init) },
		);
		const extensions = webTools ? [createIlinkWebTools(webTools)] : [];

		const runtime = await createIlinkRuntime({
			storage,
			models,
			sender,
			config: config.runtime,
			logger,
			...(outbox ? { outbox } : {}),
			...(githubBridge ? { githubBridge } : {}),
			...(extensions.length > 0 ? { extensions } : {}),
			...(media ? { media } : {}),
			mediaEnabled: Boolean(media),
			recoveryMs: RECOVERY_ALARM_MS,
			onWake: this.#alarms.onWake,
		});
		this.#runtime = runtime;
		void runtime.closed.then((end) => {
			if (end.kind === "failed") {
				this.ctx.abort("iLink harness failed");
			}
		});
		await this.#alarms.arm(runtime.wake());
		runtime.resume();
	}

	#requireRuntime(): IlinkRuntime {
		if (!this.#runtime) {
			throw new Error("iLink runtime is not initialized");
		}
		return this.#runtime;
	}

	override async alarm(): Promise<void> {
		await this.#alarms.setAt(await this.#requireRuntime().nextAlarm(Date.now()));
		this.#requireRuntime().resume();
	}

	override async fetch(request: Request): Promise<Response> {
		return handleIlinkDoRequest(request, this.#requireRuntime());
	}
}
