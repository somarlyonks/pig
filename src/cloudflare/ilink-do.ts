import { DurableObject } from "cloudflare:workers";
import { dispatchRepository, type DispatchPlanInput } from "../dispatch/plan.ts";
import type { IlinkGitHubBridge } from "../ilink/github-tools.ts";
import { handleIlinkDoRequest } from "../ilink/do-http.ts";
import { createIlinkRuntime, type IlinkRuntime } from "../ilink/runtime.ts";
import { OutboundRelaySender, OutboxBridge, RelaySender } from "../ilink/sender.ts";
import { repoKey } from "../repositories.ts";
import { createIlinkWebTools, resolveWebToolsOptions } from "../ilink/web-tools.ts";
import {
	DoRuntimeHost,
	RECOVERY_ALARM_MS,
	openDoStorage,
	r2MediaStore,
	type AlarmScheduler,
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
	readonly #host: DoRuntimeHost<IlinkRuntime>;

	constructor(ctx: DurableObjectState, env: CloudflareEnv) {
		super(ctx, env);
		this.#host = new DoRuntimeHost({
			ctx,
			label: "iLink",
			recoveryMs: RECOVERY_ALARM_MS,
			initialize: (alarms) => this.#initialize(alarms),
		});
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

	async #initialize(alarms: AlarmScheduler): Promise<IlinkRuntime> {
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

		return createIlinkRuntime({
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
			onWake: alarms.onWake,
		});
	}

	override alarm(): Promise<void> {
		return this.#host.alarm();
	}

	override async fetch(request: Request): Promise<Response> {
		return handleIlinkDoRequest(request, this.#host.requireRuntime());
	}
}
