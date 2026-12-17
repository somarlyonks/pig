import type { RunnerBriefRequest, RunnerBriefResult } from "./runner-brief.ts";

export interface RemoteRunnerConfig {
	baseUrl: string;
	token: string;
}

export class RemoteRunnerError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "RemoteRunnerError";
		this.status = status;
	}
}

/** What a Durable Object needs from a reachable runner: one brief, and its cancellation. */
export interface RunnerBriefTransport {
	runBrief(brief: RunnerBriefRequest, signal?: AbortSignal): Promise<RunnerBriefResult>;
	cancelBrief(briefId: string): Promise<unknown>;
}

export class RemoteRunnerClient implements RunnerBriefTransport {
	private readonly baseUrl: string;
	private readonly token: string;

	constructor(config: RemoteRunnerConfig) {
		this.baseUrl = config.baseUrl.replace(/\/$/, "");
		this.token = config.token;
	}

	private async call<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
		const response = await fetch(`${this.baseUrl}${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${this.token}`,
			},
			body: JSON.stringify(body),
			...(signal ? { signal } : {}),
		});
		const text = await response.text();
		if (!response.ok) {
			throw new RemoteRunnerError(
				`Runner ${path} failed (${response.status}): ${text.slice(0, 2000)}`,
				response.status,
			);
		}
		return (text === "" ? undefined : JSON.parse(text)) as T;
	}

	runBrief(brief: RunnerBriefRequest, signal?: AbortSignal): Promise<RunnerBriefResult> {
		return this.call<RunnerBriefResult>("/briefs", brief, signal);
	}

	cancelBrief(briefId: string): Promise<unknown> {
		return this.call(`/briefs/${encodeURIComponent(briefId)}/cancel`, { briefId });
	}
}
