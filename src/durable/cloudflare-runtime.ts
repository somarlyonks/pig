import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Wake } from "@earendil-works/pi-durable";
import type { RunnerBriefTransport } from "./outbound-runner.ts";
import { nextAlarmForTasks } from "./alarm.ts";
import { createPigRuntime, type PigRuntimeOptions } from "./runtime.ts";
import type { PigApp } from "./runtime-types.ts";

export interface CloudflareRuntimeOptions extends Omit<PigRuntimeOptions, "codingHost"> {
	/** Present only when this Worker accepts an outbound runner, which is also its coding host. */
	runner?: RunnerBriefTransport;
	remoteUrlForRepo?: (repo: string) => string;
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
	const { runner: rawRunner, remoteUrlForRepo, recoveryMs, ...base } = options;
	const runner = rawRunner?.runBrief ? rawRunner : undefined;
	const runtime = await createPigRuntime({
		...base,
		codingHost: runner
			? {
					kind: "remote",
					transport: runner,
					...(remoteUrlForRepo ? { remoteUrlForRepo } : {}),
				}
			: { kind: "none" },
	});

	return {
		...runtime,
		nextAlarm: async (now = Date.now()) => {
			const inspection = await runtime.harness.inspect(BACKGROUND_CONTEXT);
			return nextAlarmForTasks(inspection.tasks, now, recoveryMs ?? 60_000);
		},
		wake: () => runtime.harness.wake(),
		resume: () => runtime.harness.resume(),
	};
}
