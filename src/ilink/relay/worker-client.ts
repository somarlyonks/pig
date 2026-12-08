import type { IlinkAccountStatus } from "../docs.ts";
import type {
	IlinkAdmissionResult,
	IlinkCredentialsInput,
	IlinkOutboxActivity,
	IlinkRelayState,
	IlinkUpdateBatch,
} from "../runtime.ts";
import type { IlinkOutboxItem } from "../sender.ts";
import { signedIlinkHeaders } from "../signing.ts";

export type IlinkUpdateResponse = IlinkAdmissionResult & Partial<IlinkOutboxActivity>;

export interface IlinkOutboxPollResult extends Partial<IlinkOutboxActivity> {
	item: IlinkOutboxItem | null;
}

export interface IlinkOutboxAckResult extends Partial<IlinkOutboxActivity> {
	ok: true;
	ignored?: boolean;
}

export class WorkerClientError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "WorkerClientError";
		this.status = status;
	}
}

export interface WorkerClientOptions {
	workerUrl: string;
	secret: string;
	account: string;
	fetch?: typeof fetch;
	now?: () => number;
}

/** The relay's signed client for its account on the durable host. */
export class IlinkWorkerClient {
	private readonly base: URL;
	private readonly secret: string;
	private readonly account: string;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => number;

	constructor(options: WorkerClientOptions) {
		this.base = new URL(options.workerUrl.endsWith("/") ? options.workerUrl : `${options.workerUrl}/`);
		this.secret = options.secret;
		this.account = options.account;
		this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
		this.now = options.now ?? (() => Date.now());
	}

	private async call<T>(
		method: string,
		operation: string,
		payload?: unknown,
		signal?: AbortSignal,
	): Promise<T> {
		const url = new URL(`api/ilink/${encodeURIComponent(this.account)}/${operation}`, this.base);
		const body = payload === undefined ? "" : JSON.stringify(payload);
		const signature = await signedIlinkHeaders(
			this.secret,
			{ method, path: `${url.pathname}${url.search}`, body },
			this.now(),
		);
		const response = await this.fetchImpl(url, {
			method,
			headers: {
				...(body === "" ? {} : { "content-type": "application/json" }),
				...signature,
			},
			...(body === "" ? {} : { body }),
			...(signal ? { signal } : {}),
		});
		const text = await response.text();
		if (!response.ok) {
			throw new WorkerClientError(
				`durable host ${operation} returned ${response.status}: ${text.slice(0, 300)}`,
				response.status,
			);
		}
		return JSON.parse(text) as T;
	}

	state(): Promise<IlinkRelayState> {
		return this.call("GET", "state");
	}

	putCredentials(input: IlinkCredentialsInput): Promise<{ ok: true }> {
		return this.call("PUT", "credentials", input);
	}

	postUpdates(batch: IlinkUpdateBatch): Promise<IlinkUpdateResponse> {
		return this.call("POST", "updates", batch);
	}

	postStatus(status: IlinkAccountStatus, reason: string | null): Promise<{ ok: true }> {
		return this.call("POST", "status", { status, reason });
	}

	pollOutbox(waitMs: number, signal?: AbortSignal): Promise<IlinkOutboxPollResult> {
		return this.call<IlinkOutboxPollResult>("POST", "outbox/poll", { waitMs }, signal);
	}

	ackOutbox(id: string, error: string | null, retryable = true): Promise<IlinkOutboxAckResult> {
		return this.call<IlinkOutboxAckResult>("POST", "outbox/ack", { id, error, retryable });
	}

	async putMedia(
		key: string,
		bytes: Uint8Array,
		contentType: string,
	): Promise<{ ok: true; key: string; size: number }> {
		const url = new URL(
			`api/ilink/${encodeURIComponent(this.account)}/media/${encodeURIComponent(key)}`,
			this.base,
		);
		const signature = await signedIlinkHeaders(
			this.secret,
			{ method: "PUT", path: `${url.pathname}${url.search}`, body: bytes },
			this.now(),
		);
		const payload = Uint8Array.from(bytes);
		const response = await this.fetchImpl(url, {
			method: "PUT",
			headers: { "content-type": contentType, ...signature },
			body: payload,
		});
		const text = await response.text();
		if (!response.ok) {
			throw new WorkerClientError(
				`durable host media upload returned ${response.status}: ${text.slice(0, 300)}`,
				response.status,
			);
		}
		return JSON.parse(text) as { ok: true; key: string; size: number };
	}
}
