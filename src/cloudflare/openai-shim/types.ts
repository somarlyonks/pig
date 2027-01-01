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

export interface ChatCompletionsResource {
	create(
		params: Record<string, unknown>,
		requestOptions?: ChatCompletionRequestOptions,
	): APIResponsePromise<unknown>;
}

export interface ChatResource {
	readonly completions: ChatCompletionsResource;
}
