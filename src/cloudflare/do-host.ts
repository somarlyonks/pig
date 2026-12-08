import type { R2Bucket } from "@cloudflare/workers-types";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { Storage, Wake } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { parseModelGateway } from "../durable/model-gateway.ts";
import { createModelRuntime } from "../durable/models.ts";
import type { IlinkMediaStore } from "../ilink/http.ts";
import type { CloudflareEnv } from "./env.ts";

export function r2MediaStore(bucket: R2Bucket): IlinkMediaStore {
	return {
		async put(key, data, contentType) {
			await bucket.put(key, data, { httpMetadata: { contentType } });
		},
		async get(key) {
			const object = await bucket.get(key);
			if (!object) return null;
			return {
				body: await object.arrayBuffer(),
				contentType: object.httpMetadata?.contentType || "application/octet-stream",
			};
		},
	};
}

export const RECOVERY_ALARM_MS = 60_000;

const PROVIDER_ENV_KEYS = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"DEEPSEEK_API_KEY",
	"GEMINI_API_KEY",
	"OPENROUTER_API_KEY",
] as const;

export function seedProviderEnv(env: CloudflareEnv): void {
	for (const key of PROVIDER_ENV_KEYS) {
		const value = env[key];
		if (typeof value === "string" && value !== "") {
			process.env[key] = value;
		}
	}
}

export function openDoModels(env: CloudflareEnv): MutableModels {
	seedProviderEnv(env);
	return createModelRuntime(parseModelGateway(env.PIG_MODEL_GATEWAY));
}

export function openDoStorage(ctx: DurableObjectState, tablePrefix: string): Promise<Storage> {
	return openDurableObjectSqliteStorage(
		ctx.storage,
		tablePrefix === "" ? {} : { prefix: tablePrefix },
	);
}

/**
 * Serializes Durable Object alarm updates so concurrent `onWake` notifications
 * from `pi-durable` never race and leave a stale deadline armed.
 */
export class AlarmScheduler {
	private readonly storage: DurableObjectStorage;
	private readonly label: string;
	private readonly recoveryMs: number;
	private queue: Promise<void> = Promise.resolve();

	constructor(storage: DurableObjectStorage, label: string, recoveryMs = RECOVERY_ALARM_MS) {
		this.storage = storage;
		this.label = label;
		this.recoveryMs = recoveryMs;
	}

	readonly onWake = (wake: Wake): void => {
		void this.arm(wake).catch((error) => {
			console.error(`Could not arm the ${this.label} alarm`, error);
		});
	};

	arm(wake: Wake): Promise<void> {
		const recovery = Date.now() + this.recoveryMs;
		const at =
			wake.active && wake.at !== undefined
				? Math.min(recovery, wake.at)
				: wake.active
					? recovery
					: wake.at;
		return this.setAt(at);
	}

	setAt(at: number | undefined): Promise<void> {
		const run = async () => {
			if (at === undefined) {
				await this.storage.deleteAlarm();
			} else {
				await this.storage.setAlarm(at);
			}
		};
		const next = this.queue.then(run, run);
		this.queue = next.catch(() => {});
		return next;
	}
}
