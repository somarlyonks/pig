import { asRecord } from "../../json.ts";

export class OpenAIError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "OpenAIError";
	}
}

function extractErrorMessage(error: unknown, fallback: string | undefined): string | undefined {
	const nestedMessage = asRecord(error)?.["message"];
	if (nestedMessage) {
		return typeof nestedMessage === "string" ? nestedMessage : JSON.stringify(nestedMessage);
	}
	if (error) {
		return JSON.stringify(error);
	}
	return fallback;
}

export class APIError extends OpenAIError {
	readonly status: number | undefined;
	readonly headers: Headers | undefined;
	readonly requestID: string | null | undefined;
	readonly error: unknown;
	readonly body: string | undefined;
	readonly code: unknown;
	readonly param: unknown;
	readonly type: unknown;

	constructor(
		status: number | undefined,
		error: unknown,
		message: string | undefined,
		headers: Headers | undefined,
		options?: { body?: string | undefined; cause?: unknown },
	) {
		super(
			APIError.makeMessage(status, error, message),
			options?.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.name = "APIError";
		this.status = status;
		this.headers = headers;
		this.requestID = headers?.get("x-request-id");
		this.error = error;
		this.body = options?.body;
		const data = asRecord(error);
		this.code = data?.["code"];
		this.param = data?.["param"];
		this.type = data?.["type"];
	}

	static makeMessage(
		status: number | undefined,
		error: unknown,
		message: string | undefined,
	): string {
		const msg = extractErrorMessage(error, message);
		if (status && msg) {
			return `${status} ${msg}`;
		}
		if (status) {
			return `${status} status code (no body)`;
		}
		if (msg) {
			return msg;
		}
		return "(no status code or body)";
	}
}

export class APIConnectionError extends APIError {
	constructor(options: { message?: string | undefined; cause?: unknown } = {}) {
		super(undefined, undefined, options.message || "Connection error.", undefined, {
			cause: options.cause,
		});
		this.name = "APIConnectionError";
	}
}

export class APIConnectionTimeoutError extends APIConnectionError {
	constructor(options: { message?: string | undefined; cause?: unknown } = {}) {
		super({
			message: options.message ?? "Request timed out.",
			cause: options.cause,
		});
		this.name = "APIConnectionTimeoutError";
	}
}

export class APIUserAbortError extends APIError {
	constructor(options: { message?: string | undefined; cause?: unknown } = {}) {
		super(undefined, undefined, options.message || "Request was aborted.", undefined, {
			cause: options.cause,
		});
		this.name = "APIUserAbortError";
	}
}

export function isPlainNonEmptyObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		return false;
	}
	return Object.keys(value).length > 0;
}

export function safeJsonParse(text: string): unknown {
	if (text.trim().length === 0) {
		return undefined;
	}
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

async function readErrorBody(response: Response): Promise<string> {
	try {
		return await response.text();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

export async function buildStatusError(response: Response): Promise<APIError> {
	const rawBody = await readErrorBody(response);
	const parsed = safeJsonParse(rawBody);
	const record = asRecord(parsed);
	const unwrapped = record?.["error"] ?? parsed;
	if (isPlainNonEmptyObject(unwrapped)) {
		// Keep `body` undefined when `error` is a plain non-empty JSON object so
		// `normalizeProviderError` formats it identically to the real OpenAI SDK.
		return new APIError(response.status, unwrapped, undefined, response.headers);
	}
	const body = rawBody.length > 0 ? rawBody : undefined;
	return new APIError(response.status, undefined, body, response.headers, { body });
}
