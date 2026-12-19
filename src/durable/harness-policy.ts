import type { HarnessSettings, ToolExecutionMode } from "@earendil-works/pi-durable";

/** No single model stream may outlive a job attempt by more than this. */
const MAX_STREAM_TIMEOUT_MS = 15 * 60_000;

export function boundedStreamTimeoutMs(
	configuredMs: number,
	capMs: number = MAX_STREAM_TIMEOUT_MS,
): number {
	return Math.min(configuredMs, capMs);
}

/**
 * The run policy every PiG host shares: bounded streaming, two retries, and a
 * crash-loop limit. Hosts differ in how long a stream may run and whether tools
 * run in parallel, and in nothing else.
 */
export function harnessSettings(options: {
	streamTimeoutMs: number;
	toolExecution?: ToolExecutionMode;
}): HarnessSettings {
	return {
		extensions: [],
		...(options.toolExecution ? { toolExecution: options.toolExecution } : {}),
		stream: { timeoutMs: options.streamTimeoutMs },
		retry: { maxRetries: 2 },
		restartLimit: 5,
	};
}
