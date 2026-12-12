import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";

export const DEEPSEEK_TOOLS_BASE_URL = "https://api.deepseek.com";

const REQUEST_TIMEOUT_MS = 25_000;
const MAX_QUERY_CHARS = 128;
const MAX_URL_CHARS = 8_192;
const MAX_OUTPUT_CHARS = 24_000;
const MAX_SNIPPET_CHARS = 1_200;
const MAX_ITEM_CONTENT_CHARS = 3_000;

export interface WebToolsOptions {
	apiKey: string;
	baseUrl?: string;
	fetch?: typeof fetch;
}

interface SearchResultItem {
	title?: unknown;
	url?: unknown;
	snippet?: unknown;
	summary?: unknown;
	content?: unknown;
	rerank_score?: unknown;
}

function textResult(text: string, isError = false) {
	return {
		output: [{ type: "text" as const, text }],
		...(isError ? { isError: true } : {}),
	};
}

function asString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n…(truncated)`;
}

function formatSearchResults(results: readonly SearchResultItem[]): string {
	if (results.length === 0) return "No results found.";
	const blocks: string[] = [];
	for (let index = 0; index < results.length; index += 1) {
		const item = results[index];
		if (!item || typeof item !== "object") continue;
		const title = asString(item.title) || "(untitled)";
		const url = asString(item.url);
		const summary = asString(item.summary) || asString(item.snippet);
		const content = asString(item.content);
		const lines = [`${index + 1}. ${title}`];
		if (url) lines.push(`URL: ${url}`);
		if (summary) lines.push(truncate(summary, MAX_SNIPPET_CHARS));
		if (content) lines.push(truncate(content, MAX_ITEM_CONTENT_CHARS));
		blocks.push(lines.join("\n"));
	}
	return truncate(blocks.join("\n\n"), MAX_OUTPUT_CHARS);
}

function validateFetchUrl(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (trimmed === "" || trimmed.length > MAX_URL_CHARS) return null;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		if (parsed.username !== "" || parsed.password !== "") return null;
		return parsed.toString();
	} catch {
		return null;
	}
}

async function callDeepSeekTool(
	options: { baseUrl: string; apiKey: string; fetchImpl: typeof fetch },
	path: string,
	body: Record<string, unknown>,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
	let response: Response;
	try {
		response = await options.fetchImpl(`${options.baseUrl}${path}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${options.apiKey}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		return {
			ok: false,
			error: `DeepSeek ${path} request failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const text = await response.text();
	if (!response.ok) {
		return {
			ok: false,
			error: `DeepSeek ${path} returned ${response.status}: ${text.slice(0, 300)}`,
		};
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return { ok: false, error: `DeepSeek ${path} returned unexpected JSON` };
		}
		return { ok: true, data: parsed as Record<string, unknown> };
	} catch {
		return { ok: false, error: `DeepSeek ${path} returned non-JSON` };
	}
}

/**
 * Workers-native `web_search` and `web_fetch` tools backed by DeepSeek's
 * official Search and Fetch endpoints (`POST /v1/tools/search` and
 * `POST /v1/tools/fetch`). Runs inside the host/DO process so `DEEPSEEK_API_KEY`
 * never leaves the host or reaches a coding runner.
 */
export function createWebTools(options: WebToolsOptions) {
	const baseUrl = (options.baseUrl ?? DEEPSEEK_TOOLS_BASE_URL).replace(/\/+$/, "");
	const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
	const client = { baseUrl, apiKey: options.apiKey, fetchImpl };

	const searchTool = defineTool({
		name: "web_search",
		description:
			"Search the live web using DeepSeek Search API. Supports site:, -site:, and quoted phrases. Returns ranked titles, URLs, and summaries.",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "Search query (1 to 128 characters)." },
				count: { type: "number", description: "Number of results to return (1-20, default 8)." },
				ori_question: {
					type: "string",
					description: "Optional original user question for query optimization (max 128 chars).",
				},
				need_content: {
					type: "boolean",
					description: "Set true to include extracted page Markdown in results (default false).",
				},
			},
			required: ["query"],
			additionalProperties: false,
		},
		replay: "safe",
		async execute(params) {
			const input = params as Record<string, unknown>;
			const query = asString(input.query).slice(0, MAX_QUERY_CHARS);
			if (!query) return textResult("query is required.", true);
			const rawCount = typeof input.count === "number" ? Math.trunc(input.count) : 8;
			const count = Math.max(1, Math.min(20, Number.isFinite(rawCount) ? rawCount : 8));
			const oriQuestion = asString(input.ori_question).slice(0, MAX_QUERY_CHARS);
			const payload: Record<string, unknown> = {
				query,
				count,
				need_content: input.need_content === true,
			};
			if (oriQuestion) payload.ori_question = oriQuestion;

			const result = await callDeepSeekTool(client, "/v1/tools/search", payload);
			if (!result.ok) return textResult(result.error, true);
			const items = Array.isArray(result.data.results)
				? (result.data.results as SearchResultItem[])
				: [];
			return textResult(formatSearchResults(items));
		},
	});

	const fetchTool = defineTool({
		name: "web_fetch",
		description:
			"Fetch a public HTTP/HTTPS web page via DeepSeek Fetch API and return its title and clean Markdown content.",
		parameters: {
			type: "object",
			properties: {
				url: { type: "string", description: "Target HTTP or HTTPS URL to fetch." },
			},
			required: ["url"],
			additionalProperties: false,
		},
		replay: "safe",
		async execute(params) {
			const input = params as { url?: unknown };
			const url = validateFetchUrl(input.url);
			if (!url) return textResult("url must be a valid public http(s) URL without credentials.", true);
			const result = await callDeepSeekTool(client, "/v1/tools/fetch", { url });
			if (!result.ok) return textResult(result.error, true);
			const title = asString(result.data.title);
			const content = asString(result.data.content);
			if (!title && !content) return textResult("Page returned empty content.");
			const header = title ? `# ${title}\nURL: ${url}\n\n` : `URL: ${url}\n\n`;
			return textResult(truncate(`${header}${content}`, MAX_OUTPUT_CHARS));
		},
	});

	return [searchTool, fetchTool];
}

export function createWebToolsExtension(
	options: WebToolsOptions,
	name = "pig.web-tools",
): Extension {
	return defineExtension({
		name,
		tools: createWebTools(options),
	});
}
