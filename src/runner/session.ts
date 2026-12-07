import type { Logger } from "../logger.ts";
import {
	RunnerError,
	createWorkspace,
	executeOperation,
	type RunnerConfig,
} from "./operations.ts";

export interface RunnerSessionOptions {
	pigUrl: string;
	token: string;
	repos: string[];
	workspaceRoot: string;
	logger: Logger;
	signal: AbortSignal;
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	waitMs?: number;
	remoteUrlForRepo?: (repo: string) => string;
}

interface RunnerCall {
	id: string;
	repo: string;
	operation: string;
	workspaceId?: string;
	args: Record<string, unknown>;
}

const MAX_BACKOFF_MS = 30_000;
const COMPLETE_RETRY_MS = 120_000;

/**
 * Reports a finished call. The operation already ran, so retrying the operation
 * is never an option; only the report is retried, for as long as PiG is still
 * willing to accept it.
 */
export async function reportCompletion(
	post: () => Promise<unknown>,
	retryForMs = COMPLETE_RETRY_MS,
): Promise<boolean> {
	const deadline = Date.now() + retryForMs;
	for (let delay = 250; ; delay = Math.min(2_000, delay * 2)) {
		try {
			await post();
			return true;
		} catch {
			if (Date.now() + delay >= deadline) return false;
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
	try {
		const value = (await response.json()) as unknown;
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

async function executeCall(config: RunnerConfig, call: RunnerCall): Promise<unknown> {
	if (call.operation === "create-workspace") {
		return createWorkspace(config, call.args);
	}
	if (!call.workspaceId) {
		throw new RunnerError(400, `Operation ${call.operation} needs a workspace`);
	}
	return executeOperation(config, call.workspaceId, call.operation, call.args);
}

/**
 * Outbound transport: the runner polls PiG and answers. Nothing listens on the
 * machine, so there is no endpoint to scan, probe, or brute-force, and no
 * tunnel is needed for a laptop behind NAT.
 *
 * A Durable Object has no address of its own, so the runner polls the Worker,
 * which routes the poll to the Durable Object that owns that repository.
 */
export async function runRunnerSession(options: RunnerSessionOptions): Promise<void> {
	const fetchImpl = options.fetch ?? fetch;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const baseUrl = options.pigUrl.replace(/\/+$/, "");
	const config: RunnerConfig = {
		workspaceRoot: options.workspaceRoot,
		...(options.remoteUrlForRepo ? { remoteUrlForRepo: options.remoteUrlForRepo } : {}),
	};
	const headers = {
		authorization: `Bearer ${options.token}`,
		"content-type": "application/json",
	};
	let backoff = 1_000;
	let index = 0;

	options.logger.info("Runner session started", {
		pigUrl: baseUrl,
		repos: options.repos.length,
		transport: "outbound",
	});

	while (!options.signal.aborted) {
		const repo = options.repos[index % options.repos.length];
		index += 1;
		if (!repo) return;
		try {
			const response = await fetchImpl(`${baseUrl}/api/runner/poll`, {
				method: "POST",
				headers,
				body: JSON.stringify({ repo, waitMs: options.waitMs ?? 20_000 }),
				signal: options.signal,
			});
			if (response.status === 401 || response.status === 403) {
				options.logger.warn("Runner session rejected; check PIG_RUNNER_TOKEN", {
					status: response.status,
				});
				return;
			}
			if (!response.ok) throw new Error(`poll failed: ${response.status}`);
			const body = await readJson(response);
			const raw = body?.call;
			if (typeof raw !== "object" || raw === null) {
				backoff = 1_000;
				continue;
			}
			const record = raw as Record<string, unknown>;
			const call: RunnerCall = {
				id: String(record.id ?? ""),
				repo,
				operation: String(record.operation ?? ""),
				args:
					typeof record.args === "object" && record.args !== null
						? (record.args as Record<string, unknown>)
						: {},
				...(typeof record.workspaceId === "string"
					? { workspaceId: record.workspaceId }
					: {}),
			};
			if (call.id === "" || call.operation === "") continue;

			let result: unknown = null;
			let error: string | null = null;
			try {
				result = await executeCall(config, call);
			} catch (caught) {
				error = describe(caught);
				options.logger.warn("Runner operation failed", {
					operation: call.operation,
					workspaceId: call.workspaceId,
					error,
				});
			}
			const reported = await reportCompletion(async () => {
				const response = await fetchImpl(`${baseUrl}/api/runner/complete`, {
					method: "POST",
					headers,
					body: JSON.stringify({ repo, callId: call.id, result, error }),
					signal: options.signal,
				});
				if (!response.ok) throw new Error(`complete failed: ${response.status}`);
			});
			if (!reported) {
				// The work is done but PiG never learned the outcome. Re-running it
				// would repeat a commit or a push, so stop and let the attempt time out.
				options.logger.error("Could not report a finished runner call", {
					callId: call.id,
					operation: call.operation,
				});
				await sleep(backoff);
				backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
				continue;
			}
			backoff = 1_000;
		} catch (error) {
			if (options.signal.aborted) return;
			options.logger.warn("Runner session error; retrying", {
				error: describe(error),
				retryInMs: backoff,
			});
			await sleep(backoff);
			backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
		}
	}
}
