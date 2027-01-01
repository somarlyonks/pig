import { errorMessage } from "../error-text.ts";
import { asRecord } from "../json.ts";
import {
	defaultSleep,
	postJson,
	type HttpEndpointConfig,
	type HttpTransport,
} from "./web-tools-http.ts";

export const DEEPSEEK_TOOLS_BASE_URL = "https://api.deepseek.com";
export const EXA_API_BASE_URL = "https://api.exa.ai";

const DEEPSEEK_MAX_ATTEMPTS = 3;
const EXA_MAX_ATTEMPTS = 1;
const MAX_QUERY_CHARS = 128;
const MAX_URL_CHARS = 8_192;
const MAX_DOMAIN_CHARS = 253;
export const MAX_ITEM_CONTENT_CHARS = 3_000;
const EXA_MAX_PAGE_CHARS = 30_000;

const DOMAIN_RE =
	/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)*[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;

export type WebToolsBackend = "deepseek" | "exa";

export interface SearchInput {
	query: string;
	count: number;
	allowedDomains: string[];
	blockedDomains: string[];
	oriQuestion: string;
	needContent: boolean;
}

export interface SearchHit {
	title: string;
	url: string;
	meta: string;
	summary: string;
	content: string;
}

export interface FetchPage {
	title: string;
	content: string;
}

export interface WebToolsClientConfig {
	transport: HttpTransport;
	deepseek?: HttpEndpointConfig | undefined;
	exa?: HttpEndpointConfig | undefined;
}

export interface BackendOutcome<T> {
	value: T;
	backend: WebToolsBackend;
	note: string;
	fallbackFrom?: string;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function unicodeLength(text: string): number {
	return [...text].length;
}

function sliceUnicode(text: string, maxCodePoints: number): string {
	const chars = [...text];
	return chars.length <= maxCodePoints ? text : chars.slice(0, maxCodePoints).join("");
}

export function createWebToolsClient(options: {
	apiKey?: string | undefined;
	exaApiKey?: string | undefined;
	baseUrl?: string | undefined;
	exaBaseUrl?: string | undefined;
	fetch?: typeof fetch | undefined;
	sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}): WebToolsClientConfig {
	const deepseekApiKey = options.apiKey?.trim() || undefined;
	const exaApiKey = options.exaApiKey?.trim() || undefined;
	const deepseekBaseUrl = (options.baseUrl ?? DEEPSEEK_TOOLS_BASE_URL).replace(/\/+$/, "");
	const exaBaseUrl = (options.exaBaseUrl ?? EXA_API_BASE_URL).replace(/\/+$/, "");

	return {
		transport: {
			fetchImpl: options.fetch ?? ((input, init) => fetch(input, init)),
			sleepImpl: options.sleep ?? defaultSleep,
		},
		...(deepseekApiKey
			? {
					deepseek: {
						label: "DeepSeek",
						baseUrl: deepseekBaseUrl,
						headers: { authorization: `Bearer ${deepseekApiKey}` },
						maxAttempts: DEEPSEEK_MAX_ATTEMPTS,
					},
				}
			: {}),
		...(exaApiKey
			? {
					exa: {
						label: "Exa",
						baseUrl: exaBaseUrl,
						headers: { "x-api-key": exaApiKey },
						maxAttempts: EXA_MAX_ATTEMPTS,
					},
				}
			: {}),
	};
}

export function parseDomainList(raw: unknown, label: string): string[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) {
		throw new Error(`${label} must be a list of plain domain names without schemes or paths.`);
	}
	const domains: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string") {
			throw new Error(`${label} must be a list of plain domain names without schemes or paths.`);
		}
		const trimmed = entry.trim();
		if (trimmed === "" || trimmed.length > MAX_DOMAIN_CHARS || !DOMAIN_RE.test(trimmed)) {
			throw new Error(`${label} must be a list of plain domain names without schemes or paths.`);
		}
		domains.push(trimmed);
	}
	return domains;
}

export function parseSearchInput(input: Record<string, unknown>): SearchInput {
	const query = asString(input.query);
	if (!query) {
		throw new Error("query is required.");
	}
	const allowedDomains = parseDomainList(input.allowed_domains, "allowed_domains");
	const blockedDomains = parseDomainList(input.blocked_domains, "blocked_domains");
	if (allowedDomains.length > 0 && blockedDomains.length > 0) {
		throw new Error("allowed_domains and blocked_domains cannot be combined.");
	}
	const rawCount = typeof input.count === "number" ? Math.trunc(input.count) : 8;
	const count = Math.max(1, Math.min(20, Number.isFinite(rawCount) ? rawCount : 8));
	const oriQuestion = sliceUnicode(asString(input.ori_question), MAX_QUERY_CHARS);
	return {
		query,
		count,
		allowedDomains,
		blockedDomains,
		oriQuestion,
		needContent: input.need_content === true,
	};
}

export function buildDeepSeekQuery(
	query: string,
	allowedDomains: readonly string[],
	blockedDomains: readonly string[],
): string {
	const full = [
		query,
		allowedDomains.length > 0 ? `site:${allowedDomains.join(" OR site:")}` : "",
		...blockedDomains.map((domain) => `-site:${domain}`),
	]
		.filter(Boolean)
		.join(" ");
	if (unicodeLength(full) > MAX_QUERY_CHARS) {
		const what = full === query ? "query" : "query with domain filters";
		throw new Error(`${what} must contain at most ${MAX_QUERY_CHARS} Unicode characters.`);
	}
	return full;
}

export function validateFetchUrl(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (trimmed === "" || trimmed.length > MAX_URL_CHARS) return null;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		if (!parsed.hostname) return null;
		if (parsed.username !== "" || parsed.password !== "") return null;
		return parsed.toString();
	} catch {
		return null;
	}
}

export async function searchDeepSeek(
	transport: HttpTransport,
	endpoint: HttpEndpointConfig,
	input: SearchInput,
	deepseekQuery: string,
	signal: AbortSignal | undefined,
): Promise<SearchHit[]> {
	const payload: Record<string, unknown> = {
		query: deepseekQuery,
		count: input.count,
		need_content: input.needContent,
	};
	if (input.oriQuestion) payload.ori_question = input.oriQuestion;

	const data = await postJson(transport, endpoint, "/v1/tools/search", payload, signal);
	if (!Array.isArray(data.results)) {
		throw new Error("DeepSeek /v1/tools/search returned an invalid results payload.");
	}
	const hits: SearchHit[] = [];
	for (const entry of data.results) {
		const item = asRecord(entry);
		if (!item) continue;
		hits.push({
			title: asString(item.title),
			url: asString(item.url),
			meta: [asString(item.site_name), asString(item.date)].filter(Boolean).join(" · "),
			summary: asString(item.summary) || asString(item.snippet),
			content: asString(item.content),
		});
	}
	return hits;
}

export async function searchExa(
	transport: HttpTransport,
	endpoint: HttpEndpointConfig,
	input: SearchInput,
	signal: AbortSignal | undefined,
): Promise<SearchHit[]> {
	const payload: Record<string, unknown> = {
		query: input.query,
		type: "auto",
		numResults: input.count,
		...(input.allowedDomains.length > 0 ? { includeDomains: input.allowedDomains } : {}),
		...(input.blockedDomains.length > 0 ? { excludeDomains: input.blockedDomains } : {}),
		contents: input.needContent
			? { highlights: true, text: { maxCharacters: MAX_ITEM_CONTENT_CHARS } }
			: { highlights: true },
	};
	const data = await postJson(transport, endpoint, "/search", payload, signal);
	if (!Array.isArray(data.results)) {
		throw new Error("Exa /search returned an invalid results payload.");
	}
	const hits: SearchHit[] = [];
	for (const entry of data.results) {
		const item = asRecord(entry);
		if (!item) continue;
		const url = asString(item.url);
		if (!url) continue;
		const highlights = Array.isArray(item.highlights)
			? item.highlights
					.filter((part): part is string => typeof part === "string")
					.join(" ")
					.replace(/\s+/g, " ")
					.trim()
			: "";
		hits.push({
			title: asString(item.title),
			url,
			meta: [asString(item.author), asString(item.publishedDate)].filter(Boolean).join(" · "),
			summary: highlights,
			content: input.needContent ? asString(item.text) : "",
		});
	}
	return hits;
}

export async function fetchDeepSeek(
	transport: HttpTransport,
	endpoint: HttpEndpointConfig,
	url: string,
	signal: AbortSignal | undefined,
): Promise<FetchPage> {
	const data = await postJson(transport, endpoint, "/v1/tools/fetch", { url }, signal);
	const titleValid =
		data.title === undefined || data.title === null || typeof data.title === "string";
	if (!titleValid || typeof data.content !== "string") {
		throw new Error("DeepSeek /v1/tools/fetch returned an invalid page payload.");
	}
	return {
		title: asString(data.title),
		content: data.content.trim(),
	};
}

export function extractExaStatusError(statuses: unknown): string {
	if (!Array.isArray(statuses)) return "";
	for (const statusEntry of statuses) {
		const statusObj = asRecord(statusEntry);
		if (!statusObj || statusObj.status !== "error") continue;
		const errObj = asRecord(statusObj.error);
		if (!errObj) continue;
		const reason = asString(errObj.message) || asString(errObj.tag);
		if (reason) return reason;
	}
	return "";
}

export async function fetchExa(
	transport: HttpTransport,
	endpoint: HttpEndpointConfig,
	url: string,
	signal: AbortSignal | undefined,
): Promise<FetchPage> {
	const data = await postJson(
		transport,
		endpoint,
		"/contents",
		{ urls: [url], text: { maxCharacters: EXA_MAX_PAGE_CHARS } },
		signal,
	);
	const results = Array.isArray(data.results) ? data.results : [];
	const first = asRecord(results[0]);
	const text = typeof first?.text === "string" ? first.text.trim() : "";
	if (!text) {
		const reason = extractExaStatusError(data.statuses);
		throw new Error(reason ? `Exa could not fetch the URL: ${reason}` : "Exa returned no page text.");
	}
	return {
		title: asString(first?.title),
		content: text,
	};
}

export async function runWithBackend<T>(options: {
	client: WebToolsClientConfig;
	label: "Search" | "Fetch";
	signal: AbortSignal | undefined;
	runDeepSeek: (endpoint: HttpEndpointConfig) => Promise<T>;
	runExa: (endpoint: HttpEndpointConfig) => Promise<T>;
}): Promise<BackendOutcome<T>> {
	const { client, label, signal, runDeepSeek, runExa } = options;
	if (client.deepseek) {
		try {
			return { value: await runDeepSeek(client.deepseek), backend: "deepseek", note: "" };
		} catch (error) {
			if (signal?.aborted || !client.exa) throw error;
			const deepseekError = errorMessage(error);
			try {
				const value = await runExa(client.exa);
				return {
					value,
					backend: "exa",
					note: `(Exa fallback after DeepSeek ${label.toLowerCase()} failed: ${deepseekError})`,
					fallbackFrom: deepseekError,
				};
			} catch (fallbackError) {
				if (signal?.aborted) throw fallbackError;
				throw new Error(
					`${label} failed: ${deepseekError} (Exa fallback also failed: ${errorMessage(fallbackError)})`,
				);
			}
		}
	}
	if (client.exa) {
		return { value: await runExa(client.exa), backend: "exa", note: "" };
	}
	throw new Error("No web search/fetch API key is configured.");
}
