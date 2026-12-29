import { SseDecoder } from "@earendil-works/pi-ai/utils/sse";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

export type HeaderValue = string | null | undefined;
export type HeadersInput =
	| Headers
	| ReadonlyArray<readonly [string, HeaderValue]>
	| Readonly<Record<string, HeaderValue>>;

export type FetchFn = typeof globalThis.fetch;

export interface OpenAIClientOptions {
	apiKey?: string | null | undefined;
	baseURL?: string | null | undefined;
	dangerouslyAllowBrowser?: boolean | undefined;
	fetch?: FetchFn | undefined;
	defaultHeaders?: HeadersInput | undefined;
	timeout?: number | undefined;
	maxRetries?: number | undefined;
}

export interface ChatCompletionRequestOptions {
	signal?: AbortSignal | undefined;
	timeout?: number | undefined;
	maxRetries?: number | undefined;
	headers?: HeadersInput | undefined;
}

export interface ResponseWithData<T> {
	data: T;
	response: Response;
}

export interface APIResponsePromise<T> extends PromiseLike<T> {
	withResponse(): Promise<ResponseWithData<T>>;
	catch<TResult = never>(
		onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
	): Promise<T | TResult>;
	finally(onfinally?: (() => void) | null): Promise<T>;
}

export class OpenAIError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "OpenAIError";
	}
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
		const data = isRecord(error) ? error : undefined;
		this.code = data?.["code"];
		this.param = data?.["param"];
		this.type = data?.["type"];
	}

	static makeMessage(
		status: number | undefined,
		error: unknown,
		message: string | undefined,
	): string {
		const errorRecord = isRecord(error) ? error : undefined;
		const nestedMessage = errorRecord?.["message"];
		const msg = nestedMessage
			? typeof nestedMessage === "string"
				? nestedMessage
				: JSON.stringify(nestedMessage)
			: error
				? JSON.stringify(error)
				: message;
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

export interface ChatCompletionsResource {
	create(
		params: Record<string, unknown>,
		requestOptions?: ChatCompletionRequestOptions,
	): APIResponsePromise<unknown>;
}

export interface ChatResource {
	readonly completions: ChatCompletionsResource;
}

const PASSTHROUGH_PROPS = new Set([
	"then",
	"toJSON",
	"valueOf",
	"toString",
	"constructor",
	"inspect",
]);

function guardUnimplemented<T extends object>(target: T, prefix: string): T {
	return new Proxy(target, {
		get(obj, prop, receiver) {
			if (typeof prop !== "string" || prop in obj || PASSTHROUGH_PROPS.has(prop)) {
				return Reflect.get(obj, prop, receiver);
			}
			throw new OpenAIError(
				`OpenAI Cloudflare shim does not implement "${prefix}.${prop}". ` +
					`Only client.chat.completions.create() is supported; review the "openai" alias in wrangler.jsonc to use other OpenAI SDK APIs.`,
			);
		},
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainNonEmptyObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		return false;
	}
	return Object.keys(value).length > 0;
}

function applyHeaders(target: Headers, source: HeadersInput | undefined): void {
	if (!source) {
		return;
	}
	if (source instanceof Headers) {
		source.forEach((value, key) => {
			target.set(key, value);
		});
		return;
	}
	const entries: ReadonlyArray<readonly [string, HeaderValue]> = Array.isArray(source)
		? source
		: Object.entries(source);
	for (const [key, value] of entries) {
		if (value === null) {
			target.delete(key);
		} else if (value !== undefined) {
			target.set(key, String(value));
		}
	}
}

function buildRequestHeaders(
	apiKey: string | null,
	defaultHeaders: HeadersInput | undefined,
	requestHeaders: HeadersInput | undefined,
): Headers {
	const headers = new Headers();
	headers.set("content-type", "application/json");
	headers.set("accept", "application/json");
	if (apiKey) {
		headers.set("authorization", `Bearer ${apiKey}`);
	}
	applyHeaders(headers, defaultHeaders);
	applyHeaders(headers, requestHeaders);
	return headers;
}

function safeJsonParse(text: string): unknown {
	if (text.trim().length === 0) {
		return undefined;
	}
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

async function buildStatusError(response: Response): Promise<APIError> {
	let rawBody = "";
	try {
		rawBody = await response.text();
	} catch (error) {
		rawBody = error instanceof Error ? error.message : String(error);
	}
	const parsed = safeJsonParse(rawBody);
	const unwrappedError =
		isRecord(parsed) && parsed["error"] != null ? parsed["error"] : parsed;
	const hasPlainErrorObject = isPlainNonEmptyObject(unwrappedError);
	const errorPayload = hasPlainErrorObject ? unwrappedError : undefined;
	// Keep `body` undefined when `error` is a plain non-empty JSON object so
	// `normalizeProviderError` formats it identically to the real OpenAI SDK.
	const plainBody = !hasPlainErrorObject && rawBody.length > 0 ? rawBody : undefined;
	const message = hasPlainErrorObject ? undefined : rawBody || undefined;
	return new APIError(response.status, errorPayload, message, response.headers, {
		body: plainBody,
	});
}

function createSseStream(
	response: Response,
	controller: AbortController,
	callerSignal: AbortSignal | undefined,
	cleanupSignal: () => void,
): AsyncIterable<unknown> {
	let consumed = false;
	return {
		async *[Symbol.asyncIterator]() {
			if (consumed) {
				throw new OpenAIError("Cannot iterate over a consumed stream.");
			}
			consumed = true;
			const body = response.body;
			if (!body) {
				cleanupSignal();
				return;
			}
			const decoder = new SseDecoder();
			const reader = body.getReader();
			let finished = false;
			let receivedDone = false;

			const processEvents = (
				events: ReturnType<SseDecoder["push"]>,
			): { items: unknown[]; done: boolean } => {
				const items: unknown[] = [];
				for (const event of events) {
					if (event.data === "") {
						continue;
					}
					if (event.data.trim() === "[DONE]") {
						return { items, done: true };
					}
					let parsed: unknown;
					try {
						parsed = JSON.parse(event.data);
					} catch (cause) {
						throw new SyntaxError(
							"Error reading response: malformed server-sent event JSON.",
							{ cause },
						);
					}
					if (event.event === "error") {
						const payload =
							isRecord(parsed) && parsed["error"] != null ? parsed["error"] : parsed;
						throw new APIError(undefined, payload, undefined, response.headers);
					}
					if (isRecord(parsed) && parsed["error"]) {
						throw new APIError(undefined, parsed["error"], undefined, response.headers);
					}
					items.push(parsed);
				}
				return { items, done: false };
			};

			try {
				for (;;) {
					if (callerSignal?.aborted) {
						throw new APIUserAbortError({ cause: callerSignal.reason });
					}
					let result: Awaited<ReturnType<typeof reader.read>>;
					try {
						result = await reader.read();
					} catch (error) {
						if (callerSignal?.aborted) {
							throw new APIUserAbortError({ cause: callerSignal.reason ?? error });
						}
						throw error;
					}
					const { done, value } = result;
					if (done) {
						const trailing = processEvents(decoder.end());
						for (const item of trailing.items) {
							yield item;
						}
						if (trailing.done) {
							receivedDone = true;
						}
						finished = true;
						break;
					}
					if (value) {
						const batch = processEvents(decoder.push(value));
						for (const item of batch.items) {
							yield item;
						}
						if (batch.done) {
							receivedDone = true;
							finished = true;
							break;
						}
					}
				}
			} finally {
				cleanupSignal();
				if (!finished || receivedDone) {
					try {
						await reader.cancel();
					} catch {
						// Ignore stream cancellation errors during cleanup.
					}
				}
				if (!finished && !controller.signal.aborted) {
					controller.abort();
				}
				reader.releaseLock();
			}
		},
	};
}

function wrapResponsePromise<T>(
	rawPromise: Promise<ResponseWithData<T>>,
): APIResponsePromise<T> {
	return {
		withResponse() {
			return rawPromise;
		},
		then(onfulfilled, onrejected) {
			return rawPromise.then((result) => result.data).then(onfulfilled, onrejected);
		},
		catch(onrejected) {
			return rawPromise.then((result) => result.data).catch(onrejected);
		},
		finally(onfinally) {
			return rawPromise.then((result) => result.data).finally(onfinally);
		},
	};
}

function assertNoClientRetries(maxRetries: number | undefined): void {
	if (maxRetries !== undefined && maxRetries > 0) {
		throw new OpenAIError(
			`OpenAI Cloudflare shim does not support maxRetries (${maxRetries}). ` +
				`Pass maxRetries: 0 (or omit it); retries are handled by retryProviderRequest.`,
		);
	}
}

export class OpenAI {
	static readonly OpenAIError = OpenAIError;
	static readonly APIError = APIError;
	static readonly APIConnectionError = APIConnectionError;
	static readonly APIConnectionTimeoutError = APIConnectionTimeoutError;
	static readonly APIUserAbortError = APIUserAbortError;

	readonly apiKey: string | null;
	readonly baseURL: string;
	readonly timeout: number | undefined;
	readonly chat: ChatResource;
	readonly #fetchFn: FetchFn;
	readonly #defaultHeaders: HeadersInput | undefined;

	constructor(options: OpenAIClientOptions = {}) {
		assertNoClientRetries(options.maxRetries);
		this.apiKey = typeof options.apiKey === "string" && options.apiKey.length > 0
			? options.apiKey
			: null;
		const rawBaseUrl = options.baseURL?.trim();
		this.baseURL = rawBaseUrl ? rawBaseUrl.replace(/\/+$/, "") : DEFAULT_BASE_URL;
		this.timeout = options.timeout;
		this.#fetchFn = options.fetch ?? globalThis.fetch;
		this.#defaultHeaders = options.defaultHeaders;

		const completions: ChatCompletionsResource = guardUnimplemented(
			{
				create: (params, requestOptions) =>
					this.#createChatCompletion(params, requestOptions),
			},
			"client.chat.completions",
		);
		this.chat = guardUnimplemented({ completions }, "client.chat");

		return guardUnimplemented(this, "client");
	}

	#createChatCompletion(
		params: Record<string, unknown>,
		requestOptions?: ChatCompletionRequestOptions,
	): APIResponsePromise<unknown> {
		const rawPromise = this.#executeChatCompletion(params, requestOptions);
		return wrapResponsePromise(rawPromise);
	}

	async #executeChatCompletion(
		params: Record<string, unknown>,
		requestOptions?: ChatCompletionRequestOptions,
	): Promise<ResponseWithData<unknown>> {
		assertNoClientRetries(requestOptions?.maxRetries);
		const callerSignal = requestOptions?.signal;
		if (callerSignal?.aborted) {
			throw new APIUserAbortError({ cause: callerSignal.reason });
		}

		const controller = new AbortController();
		let timedOut = false;
		const onCallerAbort = () => {
			if (!controller.signal.aborted) {
				controller.abort(callerSignal?.reason);
			}
		};
		if (callerSignal) {
			callerSignal.addEventListener("abort", onCallerAbort, { once: true });
		}
		const cleanupSignal = () => {
			if (callerSignal) {
				callerSignal.removeEventListener("abort", onCallerAbort);
			}
		};

		const timeoutMs = requestOptions?.timeout ?? this.timeout;
		let timeoutId: ReturnType<typeof setTimeout> | undefined;
		if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
			timeoutId = setTimeout(() => {
				timedOut = true;
				if (!controller.signal.aborted) {
					controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
				}
			}, timeoutMs);
		}

		const url = `${this.baseURL}/chat/completions`;
		const headers = buildRequestHeaders(
			this.apiKey,
			this.#defaultHeaders,
			requestOptions?.headers,
		);
		const fetchFn = this.#fetchFn;

		let response: Response;
		try {
			// Call with undefined `this` binding; Cloudflare Workers throws
			// Illegal invocation if `fetch` is bound to a non-global object.
			response = await fetchFn(url, {
				method: "POST",
				headers,
				body: JSON.stringify(params),
				signal: controller.signal,
			});
		} catch (error) {
			cleanupSignal();
			if (callerSignal?.aborted) {
				throw new APIUserAbortError({ cause: callerSignal.reason ?? error });
			}
			if (timedOut) {
				throw new APIConnectionTimeoutError({ cause: error });
			}
			throw new APIConnectionError({ cause: error });
		} finally {
			if (timeoutId !== undefined) {
				clearTimeout(timeoutId);
			}
		}

		if (!response.ok) {
			cleanupSignal();
			throw await buildStatusError(response);
		}

		if (params["stream"]) {
			return {
				data: createSseStream(response, controller, callerSignal, cleanupSignal),
				response,
			};
		}

		try {
			const data: unknown = await response.json();
			return { data, response };
		} catch (error) {
			if (callerSignal?.aborted) {
				throw new APIUserAbortError({ cause: callerSignal.reason ?? error });
			}
			throw error;
		} finally {
			cleanupSignal();
		}
	}
}

export default OpenAI;
