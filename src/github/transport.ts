import type { Logger } from "../logger.ts";
import {
	GitHubRequestError,
	type GitHubResponse,
	type ResponseHeaders,
} from "./types.ts";

export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const GITHUB_USER_AGENT = "pig-github-app";

export interface GitHubRequestErrorInfo {
	route: string;
	path: string;
	params?: Record<string, unknown> | undefined;
	status: number;
}

export interface GitHubTransportOptions {
	getToken: () => Promise<string>;
	baseUrl?: string | undefined;
	fetch?: typeof globalThis.fetch | undefined;
	logger?: Logger | undefined;
	onError?: ((info: GitHubRequestErrorInfo) => void) | undefined;
}

export type GitHubRequestFn = <T = unknown>(
	route: string,
	params?: Record<string, unknown>,
) => Promise<GitHubResponse<T>>;

function encodeSegment(key: string, segment: string): string {
	if (segment === "." || segment === "..") {
		throw new Error(`Invalid GitHub route parameter "${key}": dot-segments are not allowed`);
	}
	return encodeURIComponent(segment);
}

function encodePathValue(key: string, value: string): string {
	return key === "path"
		? value
				.split("/")
				.map((segment) => encodeSegment(key, segment))
				.join("/")
		: encodeSegment(key, value);
}

function parseRoute(route: string): { method: string; pathTemplate: string; isAbsolute: boolean } {
	const trimmed = route.trim();
	const spaceIndex = trimmed.indexOf(" ");
	const method = spaceIndex === -1 ? "GET" : trimmed.slice(0, spaceIndex).toUpperCase();
	const pathTemplate = spaceIndex === -1 ? trimmed : trimmed.slice(spaceIndex + 1).trim();
	const isAbsolute = pathTemplate.startsWith("https://") || pathTemplate.startsWith("http://");
	return { method, pathTemplate, isAbsolute };
}

function interpolatePath(
	pathTemplate: string,
	params?: Record<string, unknown>,
): { path: string; usedKeys: Set<string> } {
	const usedKeys = new Set<string>();
	const path = pathTemplate.replace(/\{([^}]+)\}/g, (_match, rawKey: string) => {
		const value = params?.[rawKey];
		if (value === undefined || value === null) {
			throw new Error(`Missing required GitHub route parameter: ${rawKey}`);
		}
		usedKeys.add(rawKey);
		return encodePathValue(rawKey, String(value));
	});
	return { path, usedKeys };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function partitionParams(
	params: Record<string, unknown> | undefined,
	usedKeys: Set<string>,
): { remaining: Record<string, unknown>; customHeaders: Record<string, unknown> | undefined } {
	const remaining: Record<string, unknown> = {};
	let customHeaders: Record<string, unknown> | undefined;
	if (!params) {
		return { remaining, customHeaders };
	}
	for (const [key, value] of Object.entries(params)) {
		if (usedKeys.has(key) || value === undefined) continue;
		if (key === "headers" && isPlainRecord(value)) {
			customHeaders = value;
			continue;
		}
		remaining[key] = value;
	}
	return { remaining, customHeaders };
}

function buildRequestUrl(baseUrl: string, path: string, isAbsolute: boolean): URL {
	if (isAbsolute) {
		return new URL(path);
	}
	const normalizedPath = path.startsWith("/") ? path : `/${path}`;
	return new URL(`${baseUrl}${normalizedPath}`);
}

function buildRequestHeaders(
	token: string,
	customHeaders?: Record<string, unknown>,
): Record<string, string> {
	const headers: Record<string, string> = {
		accept: "application/vnd.github+json",
		"user-agent": GITHUB_USER_AGENT,
		"x-github-api-version": GITHUB_API_VERSION,
	};
	if (customHeaders) {
		for (const [key, value] of Object.entries(customHeaders)) {
			if (value !== undefined && value !== null) {
				headers[key.toLowerCase()] = String(value);
			}
		}
	}
	headers["authorization"] = `Bearer ${token}`;
	return headers;
}

function applyRequestPayload(
	method: string,
	url: URL,
	remaining: Record<string, unknown>,
	headers: Record<string, string>,
): string | undefined {
	if (method === "GET" || method === "HEAD") {
		for (const [key, value] of Object.entries(remaining)) {
			url.searchParams.set(key, String(value));
		}
		return undefined;
	}
	if (Object.keys(remaining).length === 0) {
		return undefined;
	}
	if (!("content-type" in headers)) {
		headers["content-type"] = "application/json";
	}
	return JSON.stringify(remaining);
}

function collectResponseHeaders(headers: Headers): ResponseHeaders {
	const result: ResponseHeaders = {};
	headers.forEach((value, key) => {
		result[key.toLowerCase()] = value;
	});
	return result;
}

function parseErrorBody(
	rawText: string,
	status: number,
): { message: string; data: unknown } {
	const fallbackMessage = rawText.trim() || `GitHub API request failed with status ${status}`;
	if (!rawText) {
		return { message: fallbackMessage, data: rawText };
	}
	try {
		const parsed = JSON.parse(rawText) as { message?: unknown };
		const message =
			typeof parsed.message === "string" && parsed.message.trim() !== ""
				? parsed.message
				: fallbackMessage;
		return { message, data: parsed };
	} catch {
		return { message: fallbackMessage, data: rawText };
	}
}

async function parseErrorResponse(
	response: Response,
	url: string,
	responseHeaders: ResponseHeaders,
): Promise<GitHubRequestError> {
	const rawText = await response.text().catch(() => "");
	const { message, data } = parseErrorBody(rawText, response.status);
	return new GitHubRequestError(message, response.status, {
		status: response.status,
		url,
		headers: responseHeaders,
		data,
	});
}

function isPlainTextAccept(accept: string | undefined): boolean {
	if (!accept) return false;
	const lower = accept.toLowerCase();
	return (
		lower.includes("application/vnd.github.diff") ||
		lower.includes("application/vnd.github.patch") ||
		lower.includes("application/vnd.github.raw") ||
		lower.startsWith("text/")
	);
}

async function decodeResponseBody(
	response: Response,
	requestHeaders: Record<string, string>,
	responseHeaders: ResponseHeaders,
): Promise<unknown> {
	if (response.status === 204 || responseHeaders["content-length"] === "0") {
		return undefined;
	}
	const text = await response.text();
	const contentType = responseHeaders["content-type"] ?? "";
	const isPlainText =
		isPlainTextAccept(requestHeaders["accept"]) ||
		(contentType !== "" && !contentType.includes("json"));
	if (isPlainText) return text;
	return text === "" ? undefined : JSON.parse(text);
}

export function createGitHubTransport(options: GitHubTransportOptions): GitHubRequestFn {
	const baseUrl = (options.baseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, "");
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const logger = options.logger;

	return async function request<T = unknown>(
		route: string,
		params?: Record<string, unknown>,
	): Promise<GitHubResponse<T>> {
		const { method, pathTemplate, isAbsolute } = parseRoute(route);
		const { path, usedKeys } = interpolatePath(pathTemplate, params);
		const { remaining, customHeaders } = partitionParams(params, usedKeys);
		const url = buildRequestUrl(baseUrl, path, isAbsolute);
		const token = await options.getToken();
		const requestHeaders = buildRequestHeaders(token, customHeaders);
		const body = applyRequestPayload(method, url, remaining, requestHeaders);
		const resolvedUrl = url.toString();

		const response = await fetchImpl(resolvedUrl, {
			method,
			headers: requestHeaders,
			...(body !== undefined ? { body } : {}),
		});
		const responseHeaders = collectResponseHeaders(response.headers);

		if (!response.ok) {
			const error = await parseErrorResponse(response, resolvedUrl, responseHeaders);
			options.onError?.({ route, path: url.pathname, params, status: response.status });
			// Route non-2xx diagnostics to debug so expected 404s like an absent
			// .pig.yml do not pollute info/warn logs.
			logger?.debug(`${method} ${url.pathname} - ${response.status} - ${error.message}`);
			throw error;
		}

		const data = await decodeResponseBody(response, requestHeaders, responseHeaders);
		return {
			data: data as T,
			status: response.status,
			headers: responseHeaders,
			url: resolvedUrl,
		};
	};
}
