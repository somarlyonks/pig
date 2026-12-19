import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Report, Storage, Wake } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import type { AppConfig } from "../config.ts";
import type { GitHubClients } from "../github/app.ts";
import type { RepoConfigLoader } from "../github/repo-config.ts";
import type { RunnerBriefTransport } from "../jobs/brief.ts";
import type { Logger } from "../logger.ts";
import { nextAlarmForTasks } from "./alarm.ts";
import { createPigRuntime } from "./runtime.ts";
import type { PigApp } from "./runtime-types.ts";

export interface CloudflareRuntimeOptions {
	storage: Storage;
	config: AppConfig;
	clients: GitHubClients;
	logger: Logger;
	/** Present only when this Worker accepts an outbound runner, which is also its coding host. */
	runner?: RunnerBriefTransport;
	remoteUrlForRepo?: (repo: string) => string;
	configLoader?: RepoConfigLoader;
	/** Injected models (tests); defaults to the configured model gateway. */
	models?: Models;
	decisionFetch?: typeof globalThis.fetch;
	now?: () => number;
	onWake?: (wake: Wake) => void;
	onReport?: (report: Report) => void;
	recoveryMs?: number;
}

export interface CloudflareRuntime extends PigApp {
	nextAlarm(now?: number): Promise<number | undefined>;
	wake(): Wake;
	resume(): void;
}

/**
 * The Durable Object's PiG app: the shared runtime, plus the alarm wiring that
 * turns its stored task deadlines into a Durable Object wakeup.
 */
export async function createCloudflareRuntime(
	options: CloudflareRuntimeOptions,
): Promise<CloudflareRuntime> {
	const runner = options.runner?.runBrief ? options.runner : undefined;
	const runtime = await createPigRuntime({
		config: options.config,
		logger: options.logger,
		clients: options.clients,
		storage: options.storage,
		codingHost: runner
			? {
					kind: "remote",
					transport: runner,
					...(options.remoteUrlForRepo
						? { remoteUrlForRepo: options.remoteUrlForRepo }
						: {}),
				}
			: { kind: "none" },
		...(options.models ? { models: options.models } : {}),
		...(options.configLoader ? { configLoader: options.configLoader } : {}),
		...(options.decisionFetch ? { decisionFetch: options.decisionFetch } : {}),
		...(options.now ? { now: options.now } : {}),
		...(options.onWake ? { onWake: options.onWake } : {}),
		...(options.onReport ? { onReport: options.onReport } : {}),
	});

	return {
		...runtime,
		nextAlarm: async (now = Date.now()) => {
			const inspection = await runtime.harness.inspect(BACKGROUND_CONTEXT);
			return nextAlarmForTasks(
				inspection.tasks,
				now,
				options.recoveryMs ?? 60_000,
			);
		},
		wake: () => runtime.harness.wake(),
		resume: () => runtime.harness.resume(),
	};
}
