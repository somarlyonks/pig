import type {
	IlinkAccountStatus,
	IlinkAdmissionResult,
	IlinkCredentialsInput,
	IlinkOutboxActivity,
	IlinkRelayState,
	IlinkUpdateBatch,
} from "../contracts.ts";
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

	private async request<T>(
		method: string,
		operationPath: string,
		options: {
			body?: string | Uint8Array;
			contentType?: string;
			signal?: AbortSignal;
			errorLabel: string;
		},
	): Promise<T> {
		const url = new URL(`api/ilink/${encodeURIComponent(this.account)}/${operationPath}`, this.base);
		const signBody = options.body ?? "";
		const signature = await signedIlinkHeaders(
			this.secret,
			{ method, path: `${url.pathname}${url.search}`, body: signBody },
			this.now(),
		);
		const hasBody = options.body !== undefined && options.body !== "";
		const fetchBody: RequestInit["body"] | undefined =
			options.body instanceof Uint8Array
				? options.body.buffer instanceof ArrayBuffer
					? (options.body as Uint8Array<ArrayBuffer>)
					: Uint8Array.from(options.body)
				: hasBody
					? options.body
					: undefined;
		const response = await this.fetchImpl(url, {
			method,
			headers: {
				...(hasBody && options.contentType ? { "content-type": options.contentType } : {}),
				...signature,
			},
			...(fetchBody !== undefined ? { body: fetchBody } : {}),
			...(options.signal ? { signal: options.signal } : {}),
		});
		const text = await response.text();
		if (!response.ok) {
			throw new WorkerClientError(
				`durable host ${options.errorLabel} returned ${response.status}: ${text.slice(0, 300)}`,
				response.status,
			);
		}
		return JSON.parse(text) as T;
	}

	private call<T>(
		method: string,
		operation: string,
		payload?: unknown,
		signal?: AbortSignal,
	): Promise<T> {
		return this.request<T>(method, operation, {
			...(payload !== undefined
				? { body: JSON.stringify(payload), contentType: "application/json" }
				: {}),
			...(signal ? { signal } : {}),
			errorLabel: operation,
		});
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

	putMedia(
		key: string,
		bytes: Uint8Array,
		contentType: string,
	): Promise<{ ok: true; key: string; size: number }> {
		return this.request("PUT", `media/${encodeURIComponent(key)}`, {
			body: bytes,
			contentType,
			errorLabel: "media upload",
		});
	}
}
