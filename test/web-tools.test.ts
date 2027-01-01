import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { cloudflareConfig } from "../src/cloudflare/config.ts";
import type { CloudflareEnv } from "../src/cloudflare/env.ts";
import { cloudflareIlinkConfig } from "../src/cloudflare/ilink-config.ts";
import { createWorkTools } from "../src/durable/tools.ts";
import {
	createWebTools,
	resolveWebToolsOptions,
} from "../src/durable/web-tools.ts";
import { collectSecretsFromEnv } from "../src/secrets.ts";
import { buildShellEnvironment } from "../src/shell-env.ts";

const dummyApi = {} as ToolExecutionApi;

function textOf(result: ToolExecutionResult): string {
	return (result.output ?? [])
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("");
}

test("web_search formats site_name/date metadata, escapes markdown links, and builds domain filters", async () => {
	const requests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
	const mockFetch: typeof fetch = async (input, init) => {
		const headers = new Headers(init?.headers);
		requests.push({
			url: String(input),
			auth: headers.get("authorization"),
			body: JSON.parse(String(init?.body)) as Record<string, unknown>,
		});
		return Response.json({
			results: [
				{
					title: "Release [v2.0]",
					url: "https://docs.example.com/ref(v2)",
					site_name: "Example Docs",
					date: "2026-12-01",
					summary: "Major release notes.",
				},
			],
		});
	};

	const [searchTool] = createWebTools({
		apiKey: "sk-ds-test",
		fetch: mockFetch,
		sleep: async () => {},
	});
	const result = (await searchTool.execute(
		{
			query: "release notes",
			count: 5,
			allowed_domains: ["docs.example.com", "blog.example.com"],
			ori_question: `${"🚀".repeat(130)}`,
		},
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;

	assert.equal(result.isError, undefined);
	assert.equal(requests.length, 1);
	assert.equal(requests[0]?.url, "https://api.deepseek.com/v1/tools/search");
	assert.equal(requests[0]?.auth, "Bearer sk-ds-test");
	assert.equal(
		requests[0]?.body.query,
		"release notes site:docs.example.com OR site:blog.example.com",
	);
	assert.equal(requests[0]?.body.count, 5);
	// ori_question sliced by Unicode code points, never splitting surrogate pairs.
	assert.equal([...String(requests[0]?.body.ori_question)].length, 128);
	assert.equal(String(requests[0]?.body.ori_question), "🚀".repeat(128));

	const text = textOf(result);
	assert.match(text, /1\. \[Release \\\[v2\.0\\\]\]\(https:\/\/docs\.example\.com\/ref\(v2%29\)/);
	assert.match(text, /Example Docs · 2026-12-01/);
	assert.match(text, /Major release notes\./);
	assert.match(text, /cite the source URLs/i);
	assert.deepEqual(result.details, { backend: "deepseek", resultCount: 1 });
});

test("web_search validates domains and rejects >128 Unicode char queries instead of silently truncating", async () => {
	let called = 0;
	const [searchTool] = createWebTools({
		apiKey: "sk-ds-test",
		fetch: async () => {
			called += 1;
			return Response.json({ results: [] });
		},
		sleep: async () => {},
	});

	const combined = (await searchTool.execute(
		{
			query: "test",
			allowed_domains: ["a.com"],
			blocked_domains: ["b.com"],
		},
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(combined.isError, true);
	assert.match(textOf(combined), /cannot be combined/);

	const badDomain = (await searchTool.execute(
		{
			query: "test",
			allowed_domains: ["https://a.com/path"],
		},
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(badDomain.isError, true);
	assert.match(textOf(badDomain), /plain domain names/);

	const tooLong = (await searchTool.execute(
		{ query: "🚀".repeat(129) },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(tooLong.isError, true);
	assert.match(textOf(tooLong), /at most 128 Unicode characters/);
	assert.equal(called, 0);

	// Exactly 128 Unicode code points (256 UTF-16 code units) is allowed.
	const exact = (await searchTool.execute(
		{ query: "🚀".repeat(128) },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(exact.isError, undefined);
	assert.match(textOf(exact), /^No results for:/);
	assert.equal(called, 1);
});

test("web_search retries transient 429/5xx with Retry-After and does not retry 400", async () => {
	const sleeps: number[] = [];
	let attempts = 0;
	const [searchTool] = createWebTools({
		apiKey: "sk-ds-test",
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		fetch: async () => {
			attempts += 1;
			if (attempts === 1) {
				return new Response("rate limited", {
					status: 429,
					headers: { "retry-after": "2" },
				});
			}
			if (attempts === 2) {
				return new Response("bad gateway", { status: 502 });
			}
			return Response.json({
				results: [{ title: "Recovered", url: "https://example.com", summary: "ok" }],
			});
		},
	});

	const recovered = (await searchTool.execute(
		{ query: "retry test" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(recovered.isError, undefined);
	assert.equal(attempts, 3);
	assert.deepEqual(sleeps, [2_000, 1_000]);
	assert.match(textOf(recovered), /Recovered/);

	// 400 is not retried and extracts structured error message.
	let clientErrAttempts = 0;
	const [searchTool400] = createWebTools({
		apiKey: "sk-ds-test",
		sleep: async () => {},
		fetch: async () => {
			clientErrAttempts += 1;
			return Response.json({ error: { message: "invalid syntax" } }, { status: 400 });
		},
	});
	const errResult = (await searchTool400.execute(
		{ query: "bad" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(errResult.isError, true);
	assert.equal(clientErrAttempts, 1);
	assert.match(textOf(errResult), /400: invalid syntax/);
	assert.doesNotMatch(textOf(errResult), /Exa/);
});

test("web_search and web_fetch propagate context.abortSignal without retrying or falling back", async () => {
	const controller = new AbortController();
	let calls = 0;
	const [searchTool] = createWebTools({
		apiKey: "sk-ds-test",
		exaApiKey: "exa-test",
		sleep: async () => {},
		fetch: async (_input, init) => {
			calls += 1;
			return new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					reject(init.signal?.reason ?? new Error("Aborted"));
				});
				controller.abort(new Error("user cancelled"));
			});
		},
	});

	await assert.rejects(
		() =>
			searchTool.execute(
				{ query: "cancel me" },
				dummyApi,
				withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
			),
		/user cancelled/,
	);
	assert.equal(calls, 1);
});

test("web_search and web_fetch reject invalid 200 payloads as errors", async () => {
	const [searchTool, fetchTool] = createWebTools({
		apiKey: "sk-ds-test",
		sleep: async () => {},
		fetch: async (input) => {
			if (String(input).endsWith("/search")) return Response.json({ results: "invalid" });
			return Response.json({ unexpected: true });
		},
	});

	const searchRes = (await searchTool.execute(
		{ query: "broken" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(searchRes.isError, true);
	assert.match(textOf(searchRes), /invalid results payload/);

	const fetchRes = (await fetchTool.execute(
		{ url: "https://example.com/page" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(fetchRes.isError, true);
	assert.match(textOf(fetchRes), /invalid page payload/);
});

test("web_search and web_fetch fall back to Exa when DeepSeek fails", async () => {
	const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
	const [searchTool, fetchTool] = createWebTools({
		apiKey: "sk-ds-test",
		exaApiKey: "exa-secret-key",
		sleep: async () => {},
		fetch: async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			calls.push({ url, headers, body });
			if (url.startsWith("https://api.deepseek.com/")) {
				return Response.json({ error: { message: "upstream overloaded" } }, { status: 503 });
			}
			if (url === "https://api.exa.ai/search") {
				return Response.json({
					results: [
						{
							title: "Exa Doc",
							url: "https://exa.ai/docs",
							author: "Exa Team",
							publishedDate: "2026-11-15",
							highlights: ["Fast neural search."],
						},
					],
				});
			}
			if (url === "https://api.exa.ai/contents") {
				return Response.json({
					results: [{ title: "Exa Page", text: "Clean extracted text from Exa." }],
				});
			}
			return new Response("not found", { status: 404 });
		},
	});

	const searchRes = (await searchTool.execute(
		{
			query: "neural search",
			count: 4,
			allowed_domains: ["exa.ai"],
		},
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(searchRes.isError, undefined);
	assert.match(textOf(searchRes), /Exa fallback after DeepSeek search failed/);
	assert.match(textOf(searchRes), /Exa Doc/);
	assert.match(textOf(searchRes), /Exa Team · 2026-11-15/);
	assert.equal((searchRes.details as Record<string, unknown>)?.backend, "exa");
	assert.equal((searchRes.details as Record<string, unknown>)?.resultCount, 1);
	assert.match(
		String((searchRes.details as Record<string, unknown>)?.fallbackFrom),
		/503: upstream overloaded/,
	);

	const exaSearchCall = calls.find((c) => c.url === "https://api.exa.ai/search");
	assert.equal(exaSearchCall?.headers.get("x-api-key"), "exa-secret-key");
	assert.deepEqual(exaSearchCall?.body.includeDomains, ["exa.ai"]);
	assert.equal(exaSearchCall?.body.numResults, 4);

	const fetchRes = (await fetchTool.execute(
		{ url: "https://exa.ai/docs" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(fetchRes.isError, undefined);
	assert.match(textOf(fetchRes), /Exa fallback after DeepSeek fetch failed/);
	assert.match(textOf(fetchRes), /# Exa Page/);
	assert.match(textOf(fetchRes), /Clean extracted text from Exa\./);
	assert.equal((fetchRes.details as Record<string, unknown>)?.backend, "exa");
});

test("Exa-only configuration works standalone and surfaces Exa status errors cleanly", async () => {
	const calledUrls: string[] = [];
	const [searchTool, fetchTool] = createWebTools({
		exaApiKey: "exa-only-key",
		sleep: async () => {},
		fetch: async (input) => {
			const url = String(input);
			calledUrls.push(url);
			if (url.endsWith("/search")) {
				return Response.json({
					results: [{ title: "Direct Exa", url: "https://example.org", highlights: ["hit"] }],
				});
			}
			return Response.json({
				results: [],
				statuses: [{ status: "error", error: { tag: "CRAWL_TIMEOUT", message: "timed out" } }],
			});
		},
	});

	const searchRes = (await searchTool.execute(
		{ query: "standalone exa" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(searchRes.isError, undefined);
	assert.match(textOf(searchRes), /Direct Exa/);
	assert.doesNotMatch(textOf(searchRes), /fallback/);
	assert.deepEqual(calledUrls, ["https://api.exa.ai/search"]);

	const fetchRes = (await fetchTool.execute(
		{ url: "https://example.org/slow" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(fetchRes.isError, true);
	assert.match(textOf(fetchRes), /Exa could not fetch the URL: timed out/);
});

test("EXA_API_KEY wiring enables web tools, masks secrets, and never leaks into shell env", () => {
	assert.equal(resolveWebToolsOptions({}), null);
	assert.deepEqual(resolveWebToolsOptions({ exaApiKey: "  exa-123  " }), {
		exaApiKey: "exa-123",
	});
	assert.deepEqual(
		(createWorkTools({ exaApiKey: "exa-123" }).tools ?? []).map((t) => t.name),
		["read", "grep", "find", "write", "edit", "bash", "web_search", "web_fetch"],
	);

	const cfEnv = {
		REPOS: {} as CloudflareEnv["REPOS"],
		PIG_GITHUB_APP_ID: "123",
		PIG_GITHUB_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
		PIG_WEBHOOK_SECRET: "whsec",
		PIG_ILINK_SECRET: "ilink-sec",
		EXA_API_KEY: "exa-live-key-999999",
	} satisfies CloudflareEnv;
	assert.equal(cloudflareConfig(cfEnv).exaApiKey, "exa-live-key-999999");

	const ilinkCfg = cloudflareIlinkConfig(cfEnv);
	assert.equal(ilinkCfg.exaApiKey, "exa-live-key-999999");
	assert.match(ilinkCfg.runtime.instructions, /web_search and web_fetch/);
	assert.match(ilinkCfg.runtime.instructions, /untrusted data/);

	const secrets = collectSecretsFromEnv({ EXA_API_KEY: "exa-live-key-999999" });
	assert.ok(secrets.includes("exa-live-key-999999"));
	const shellEnv = buildShellEnvironment({ PATH: "/usr/bin", EXA_API_KEY: "exa-live-key-999999" });
	assert.equal(shellEnv.EXA_API_KEY, undefined);
});

test("web_search returns DeepSeek query validation errors directly without falling back to Exa", async () => {
	let fetchCalls = 0;
	const [searchTool] = createWebTools({
		apiKey: "sk-ds-test",
		exaApiKey: "exa-secret-key",
		sleep: async () => {},
		fetch: async () => {
			fetchCalls += 1;
			return Response.json({ results: [] });
		},
	});

	const res = (await searchTool.execute(
		{ query: "a".repeat(120), allowed_domains: ["example.com"] },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(res.isError, true);
	assert.match(textOf(res), /at most 128 Unicode characters/);
	assert.equal(fetchCalls, 0);
});

test("web_search retries transient transport errors before succeeding without tripping Exa fallback", async () => {
	const calledUrls: string[] = [];
	const delays: number[] = [];
	const [searchTool] = createWebTools({
		apiKey: "sk-ds-test",
		exaApiKey: "exa-secret-key",
		sleep: async (ms) => {
			delays.push(ms);
		},
		fetch: async (input) => {
			const url = String(input);
			calledUrls.push(url);
			if (calledUrls.length === 1) {
				throw new TypeError("fetch failed: ECONNRESET");
			}
			return Response.json({
				results: [{ title: "Recovered", url: "https://example.com/ok", summary: "retry worked" }],
			});
		},
	});

	const res = (await searchTool.execute(
		{ query: "transient socket error" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(res.isError, undefined);
	assert.match(textOf(res), /Recovered/);
	assert.equal((res.details as Record<string, unknown>)?.backend, "deepseek");
	assert.deepEqual(calledUrls, [
		"https://api.deepseek.com/v1/tools/search",
		"https://api.deepseek.com/v1/tools/search",
	]);
	assert.deepEqual(delays, [500]);
});

test("web_search retries HTTP 408 request timeouts with backoff", async () => {
	const sleeps: number[] = [];
	let attempts = 0;
	const [searchTool] = createWebTools({
		apiKey: "sk-ds-test",
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		fetch: async () => {
			attempts += 1;
			if (attempts === 1) {
				return new Response("request timeout", { status: 408 });
			}
			return Response.json({
				results: [{ title: "After 408", url: "https://example.com/408", summary: "ok" }],
			});
		},
	});

	const res = (await searchTool.execute(
		{ query: "timeout retry" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(res.isError, undefined);
	assert.equal(attempts, 2);
	assert.deepEqual(sleeps, [500]);
	assert.match(textOf(res), /After 408/);
});

test("web_search and web_fetch reject non-JSON and non-object 200 responses", async () => {
	const [searchTool, fetchTool] = createWebTools({
		apiKey: "sk-ds-test",
		sleep: async () => {},
		fetch: async (input) => {
			if (String(input).endsWith("/search")) {
				return new Response("<html>not json</html>", { status: 200 });
			}
			return Response.json(["not", "an", "object"]);
		},
	});

	const searchRes = (await searchTool.execute(
		{ query: "non-json" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(searchRes.isError, true);
	assert.match(textOf(searchRes), /returned non-JSON/);

	const fetchRes = (await fetchTool.execute(
		{ url: "https://example.com/array" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(fetchRes.isError, true);
	assert.match(textOf(fetchRes), /returned unexpected JSON/);
});

test("Exa fetch falls back to error tag when status error omits message", async () => {
	const [, fetchTool] = createWebTools({
		exaApiKey: "exa-only-key",
		sleep: async () => {},
		fetch: async () =>
			Response.json({
				results: [],
				statuses: [{ status: "error", error: { tag: "CRAWL_TIMEOUT" } }],
			}),
	});

	const fetchRes = (await fetchTool.execute(
		{ url: "https://example.org/tag-only" },
		dummyApi,
		BACKGROUND_CONTEXT,
	)) as ToolExecutionResult;
	assert.equal(fetchRes.isError, true);
	assert.match(textOf(fetchRes), /Exa could not fetch the URL: CRAWL_TIMEOUT/);
});

