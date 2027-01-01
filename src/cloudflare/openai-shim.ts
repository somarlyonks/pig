import {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIError,
	APIUserAbortError,
	OpenAIError,
	buildStatusError,
} from "./openai-shim/errors.ts";
import { classifyRequestError, createRequestSignal, type RequestSignal } from "./openai-shim/signal.ts";
import { createSseStream } from "./openai-shim/sse.ts";
import type {
	APIResponsePromise,
	ChatCompletionRequestOptions,
	ChatCompletionsResource,
	ChatResource,
	FetchFn,
	HeadersInput,
	HeaderValue,
	OpenAIClientOptions,
	ResponseWithData,
} from "./openai-shim/types.ts";

export {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIError,
	APIUserAbortError,
	OpenAIError,
} from "./openai-shim/errors.ts";
export type * from "./openai-shim/types.ts";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const PASSTHROUGH_PROPS = new Set(["then", "toJSON", "valueOf", "toString", "constructor", "inspect"]);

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

function applyHeaders(target: Headers, source: HeadersInput | undefined): void {
	if (!source) return;
	if (source instanceof Headers) {
		source.forEach((value, key) => target.set(key, value));
		return;
	}
	const entries: ReadonlyArray<readonly [string, HeaderValue]> = Array.isArray(source)
		? source
		: Object.entries(source);
	for (const [key, value] of entries) {
		if (value === null) target.delete(key);
		else if (value !== undefined) target.set(key, String(value));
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
	if (apiKey) headers.set("authorization", `Bearer ${apiKey}`);
	applyHeaders(headers, defaultHeaders);
	applyHeaders(headers, requestHeaders);
	return headers;
}

function wrapResponsePromise<T>(rawPromise: Promise<ResponseWithData<T>>): APIResponsePromise<T> {
	return {
		withResponse: () => rawPromise,
		then: (onfulfilled, onrejected) =>
			rawPromise.then((result) => result.data).then(onfulfilled, onrejected),
		catch: (onrejected) => rawPromise.then((result) => result.data).catch(onrejected),
		finally: (onfinally) => rawPromise.then((result) => result.data).finally(onfinally),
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

async function readJsonResponse(response: Response, requestSignal: RequestSignal): Promise<unknown> {
	try {
		return await response.json();
	} catch (error) {
		throw classifyRequestError(requestSignal, error, "read");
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
		this.apiKey =
			typeof options.apiKey === "string" && options.apiKey.length > 0 ? options.apiKey : null;
		const rawBaseUrl = options.baseURL?.trim();
		this.baseURL = rawBaseUrl ? rawBaseUrl.replace(/\/+$/, "") : DEFAULT_BASE_URL;
		this.timeout = options.timeout;
		this.#fetchFn = options.fetch ?? globalThis.fetch;
		this.#defaultHeaders = options.defaultHeaders;

		const completions: ChatCompletionsResource = guardUnimplemented(
			{
				create: (params, requestOptions) =>
					wrapResponsePromise(this.#executeChatCompletion(params, requestOptions)),
			},
			"client.chat.completions",
		);
		this.chat = guardUnimplemented({ completions }, "client.chat");

		return guardUnimplemented(this, "client");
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

		const requestSignal = createRequestSignal(callerSignal, requestOptions?.timeout ?? this.timeout);
		const url = `${this.baseURL}/chat/completions`;
		const headers = buildRequestHeaders(this.apiKey, this.#defaultHeaders, requestOptions?.headers);
		const fetchFn = this.#fetchFn;

		const response = await requestSignal.runFetch((signal) =>
			// Call with undefined `this` binding; Cloudflare Workers throws
			// Illegal invocation if `fetch` is bound to a non-global object.
			fetchFn(url, {
				method: "POST",
				headers,
				body: JSON.stringify(params),
				signal,
			}),
		);

		if (!response.ok) {
			throw await buildStatusError(response);
		}
		if (params["stream"]) {
			return { data: createSseStream(response, requestSignal), response };
		}
		return { data: await readJsonResponse(response, requestSignal), response };
	}
}

export default OpenAI;
