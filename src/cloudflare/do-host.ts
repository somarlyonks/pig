import type { R2Bucket } from "@cloudflare/workers-types";
import type { SessionEnd, Storage, Wake } from "@earendil-works/pi-durable";
import {
	openDurableObjectSqliteStorage,
	type DurableObjectSqliteStorage,
} from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { IlinkMediaStore } from "../ilink/contracts.ts";

export function r2MediaStore(bucket: R2Bucket): IlinkMediaStore {
	return {
		async put(key, data, contentType) {
			await bucket.put(key, data, { httpMetadata: { contentType } });
		},
		async get(key) {
			const object = await bucket.get(key);
			if (!object) return null;
			return {
				body: object.body as unknown as ReadableStream<Uint8Array>,
				contentType: object.httpMetadata?.contentType || "application/octet-stream",
				size: object.size,
			};
		},
	};
}

export const RECOVERY_ALARM_MS = 60_000;

export interface AlarmStorage {
	setAlarm(scheduledTime: number | Date): Promise<void>;
	deleteAlarm(): Promise<void>;
}

export interface DoHostContext {
	readonly storage: AlarmStorage;
	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
	abort(reason?: string): void;
}

export interface AlarmedRuntime {
	nextAlarm(now?: number): Promise<number | undefined>;
	wake(): Wake;
	resume(): void;
	closed: Promise<SessionEnd>;
}

export interface DoRuntimeHostOptions<TRuntime extends AlarmedRuntime> {
	ctx: DoHostContext;
	label: string;
	recoveryMs?: number;
	initialize: (alarms: AlarmScheduler) => Promise<TRuntime>;
	afterInitialize?: (runtime: TRuntime) => Promise<void>;
}

export function openDoStorage(
	ctx: { storage: DurableObjectSqliteStorage },
	tablePrefix: string,
): Promise<Storage> {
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
	private readonly storage: AlarmStorage;
	private readonly label: string;
	private readonly recoveryMs: number;
	private queue: Promise<void> = Promise.resolve();

	constructor(storage: AlarmStorage, label: string, recoveryMs = RECOVERY_ALARM_MS) {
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

/**
 * Shared Durable Object runtime host managing `blockConcurrencyWhile()` startup,
 * `AlarmScheduler` wiring, `runtime.closed` failure aborts, `requireRuntime()`,
 * and `alarm()` rescheduling.
 */
export class DoRuntimeHost<TRuntime extends AlarmedRuntime> {
	readonly alarms: AlarmScheduler;
	#runtime: TRuntime | null = null;
	readonly #ctx: DoHostContext;
	readonly #label: string;
	readonly #initialize: (alarms: AlarmScheduler) => Promise<TRuntime>;
	readonly #afterInitialize: ((runtime: TRuntime) => Promise<void>) | undefined;

	constructor(options: DoRuntimeHostOptions<TRuntime>) {
		this.#ctx = options.ctx;
		this.#label = options.label;
		this.#initialize = options.initialize;
		this.#afterInitialize = options.afterInitialize;
		this.alarms = new AlarmScheduler(
			options.ctx.storage,
			options.label,
			options.recoveryMs ?? RECOVERY_ALARM_MS,
		);
		void this.#ctx.blockConcurrencyWhile(() => Promise.resolve().then(() => this.#start()));
	}

	async #start(): Promise<void> {
		const runtime = await this.#initialize(this.alarms);
		this.#runtime = runtime;
		await this.#afterInitialize?.(runtime);
		void runtime.closed.then((end) => {
			if (end.kind === "failed") {
				this.#ctx.abort(`${this.#label} harness failed`);
			}
		});
		await this.alarms.arm(runtime.wake());
		runtime.resume();
	}

	requireRuntime(): TRuntime {
		if (!this.#runtime) {
			throw new Error(`${this.#label} runtime is not initialized`);
		}
		return this.#runtime;
	}

	async alarm(): Promise<void> {
		const runtime = this.requireRuntime();
		await this.alarms.setAt(await runtime.nextAlarm(Date.now()));
		runtime.resume();
	}
}
