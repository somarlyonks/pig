import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build as esbuild } from "esbuild";
import type { Api, Context, Model, UserMessage } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi as realOpenAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { formatProviderError, normalizeProviderError } from "@earendil-works/pi-ai/utils/error-body";
import { retryProviderRequest } from "@earendil-works/pi-ai/utils/provider-retry";
import OpenAI, {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIError,
	APIUserAbortError,
	OpenAIError,
} from "../src/cloudflare/openai-shim.ts";
import { parseSseEvent } from "../src/cloudflare/openai-shim/sse.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function stripJsoncComments(source: string): string {
	let out = "";
	let inString = false;
	let escaped = false;
	for (let i = 0; i < source.length; i++) {
		const ch = source[i]!;
		const next = source[i + 1];
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < source.length && source[i] !== "\n") {
				i++;
			}
			if (i < source.length) {
				out += "\n";
			}
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
				i++;
			}
			i++;
			continue;
		}
		out += ch;
	}
	return out;
}

interface RunningServer {
	baseUrl: string;
	close(): Promise<void>;
}

async function startServer(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<RunningServer> {
	const server = createServer(handler);
	await new Promise<void>((ready) => {
		server.listen(0, "127.0.0.1", ready);
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		close: () =>
			new Promise<void>((closed) => {
				server.close(() => closed());
				server.closeAllConnections();
			}),
	};
}

function readRequestBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolveBody, rejectBody) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
		req.on("error", rejectBody);
	});
}

test("sends POST /chat/completions with JSON body, merged headers, and null header suppression", async () => {
	let seenMethod: string | undefined;
	let seenUrl: string | undefined;
	let seenHeaders: IncomingMessage["headers"] = {};
	let seenBody: unknown;

	const server = await startServer(async (req, res) => {
		seenMethod = req.method;
		seenUrl = req.url;
		seenHeaders = req.headers;
		seenBody = JSON.parse(await readRequestBody(req));
		res.writeHead(200, { "content-type": "application/json", "x-request-id": "req-1" });
		res.end(JSON.stringify({ id: "chatcmpl-1", choices: [] }));
	});

	try {
		const client = new OpenAI({
			apiKey: "sk-test-key",
			baseURL: `${server.baseUrl}///`,
			dangerouslyAllowBrowser: true,
			defaultHeaders: {
				"X-Custom": "from-default",
				"X-Suppress": "should-be-removed",
				Authorization: null,
			},
		});

		const { data, response } = await client.chat.completions
			.create(
				{ model: "gpt-test", messages: [{ role: "user", content: "hi" }], stream: false },
				{ headers: { "X-Suppress": null, "X-Per-Request": "yes" } },
			)
			.withResponse();

		assert.equal(seenMethod, "POST");
		assert.equal(seenUrl, "/v1/chat/completions");
		assert.equal(seenHeaders["content-type"], "application/json");
		assert.equal(seenHeaders["accept"], "application/json");
		assert.equal(seenHeaders["authorization"], undefined);
		assert.equal(seenHeaders["x-custom"], "from-default");
		assert.equal(seenHeaders["x-suppress"], undefined);
		assert.equal(seenHeaders["x-per-request"], "yes");
		assert.deepEqual(seenBody, {
			model: "gpt-test",
			messages: [{ role: "user", content: "hi" }],
			stream: false,
		});
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("x-request-id"), "req-1");
		assert.deepEqual(data, { id: "chatcmpl-1", choices: [] });

		// Without null suppression, Authorization: Bearer ${apiKey} is sent.
		const authedClient = new OpenAI({
			apiKey: "sk-bearer-token",
			baseURL: server.baseUrl,
		});
		const directData = await authedClient.chat.completions.create({
			model: "gpt-test",
			messages: [],
		});
		assert.equal(seenHeaders["authorization"], "Bearer sk-bearer-token");
		assert.deepEqual(directData, { id: "chatcmpl-1", choices: [] });
	} finally {
		await server.close();
	}
});

test("decodes SSE across arbitrary byte/UTF-8 chunk splits, CRLF endings, comments, and [DONE]", async () => {
	const payload = [
		": keep-alive comment\r\n",
		"\r\n",
		`data: ${JSON.stringify({ id: "1", choices: [{ delta: { content: "Hello 🌍" } }] })}\r\n`,
		"\r\n",
		`data: ${JSON.stringify({ id: "2", choices: [{ delta: { content: " 世界" } }] })}\n`,
		"\n",
		"data: [DONE]\r\n",
		"\r\n",
		`data: ${JSON.stringify({ id: "ignored-after-done" })}\r\n\r\n`,
	].join("");

	const server = await startServer((req, res) => {
		req.resume();
		res.writeHead(200, { "content-type": "text/event-stream" });
		const bytes = Buffer.from(payload, "utf8");
		// Split every 3 bytes so multi-byte UTF-8 characters and CRLF boundaries are split across chunks.
		let offset = 0;
		const writeNext = () => {
			if (offset >= bytes.length) {
				res.end();
				return;
			}
			res.write(bytes.subarray(offset, offset + 3));
			offset += 3;
			setImmediate(writeNext);
		};
		writeNext();
	});

	try {
		const client = new OpenAI({ apiKey: "sk-sse", baseURL: server.baseUrl });
		const { data, response } = await client.chat.completions
			.create({ model: "m", messages: [], stream: true })
			.withResponse();

		assert.equal(response.status, 200);
		const chunks: unknown[] = [];
		for await (const chunk of data as AsyncIterable<unknown>) {
			chunks.push(chunk);
		}
		assert.deepEqual(chunks, [
			{ id: "1", choices: [{ delta: { content: "Hello 🌍" } }] },
			{ id: "2", choices: [{ delta: { content: " 世界" } }] },
		]);
	} finally {
		await server.close();
	}
});

test("flushes trailing SSE event on stream EOF without [DONE]", async () => {
	const server = await startServer((req, res) => {
		req.resume();
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(`data: ${JSON.stringify({ id: "final", choices: [{ finish_reason: "stop" }] })}`);
	});

	try {
		const client = new OpenAI({ apiKey: "sk-eof", baseURL: server.baseUrl });
		const { data } = await client.chat.completions
			.create({ model: "m", messages: [], stream: true })
			.withResponse();
		const chunks: unknown[] = [];
		for await (const chunk of data as AsyncIterable<unknown>) {
			chunks.push(chunk);
		}
		assert.deepEqual(chunks, [{ id: "final", choices: [{ finish_reason: "stop" }] }]);
	} finally {
		await server.close();
	}
});

test("throws structured errors for non-2xx JSON, plain-text, and empty bodies and preserves retry-after", async () => {
	let mode: "json-429" | "text-502" | "empty-503" | "no-retry-500" = "json-429";
	let attempts = 0;

	const server = await startServer((req, res) => {
		req.resume();
		attempts++;
		if (mode === "json-429") {
			if (attempts === 1) {
				res.writeHead(429, {
					"content-type": "application/json",
					"retry-after": "0",
					"x-request-id": "req-429",
				});
				res.end(
					JSON.stringify({
						error: {
							message: "Rate limit exceeded",
							type: "rate_limit_error",
							code: "rate_limit",
						},
					}),
				);
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(`data: ${JSON.stringify({ id: "ok" })}\n\ndata: [DONE]\n\n`);
			return;
		}
		if (mode === "text-502") {
			res.writeHead(502, { "content-type": "text/plain" });
			res.end("Bad Gateway upstream");
			return;
		}
		if (mode === "empty-503") {
			res.writeHead(503);
			res.end();
			return;
		}
		res.writeHead(500, { "x-should-retry": "false", "content-type": "text/plain" });
		res.end("fatal server error");
	});

	try {
		const client = new OpenAI({ apiKey: "sk-err", baseURL: server.baseUrl });

		// 1. Direct 429 JSON error fields
		await assert.rejects(
			() =>
				client.chat.completions
					.create({ model: "m", messages: [], stream: true })
					.withResponse(),
			(error: unknown) => {
				assert.ok(error instanceof APIError);
				assert.equal(error.status, 429);
				assert.ok(error.headers instanceof Headers);
				assert.equal(error.headers.get("retry-after"), "0");
				assert.equal(error.requestID, "req-429");
				assert.deepEqual(error.error, {
					message: "Rate limit exceeded",
					type: "rate_limit_error",
					code: "rate_limit",
				});
				assert.equal(error.code, "rate_limit");
				assert.equal(error.type, "rate_limit_error");
				assert.equal(
					formatProviderError(normalizeProviderError(error)),
					'429: {"message":"Rate limit exceeded","type":"rate_limit_error","code":"rate_limit"}',
				);
				return true;
			},
		);

		// 2. retryProviderRequest retries 429 with retry-after and succeeds on attempt 2
		attempts = 0;
		const retried = await retryProviderRequest(
			() =>
				client.chat.completions
					.create({ model: "m", messages: [], stream: true })
					.withResponse(),
			{ maxRetries: 2 },
		);
		assert.equal(attempts, 2);
		assert.equal(retried.response.status, 200);

		// 3. Plain-text 502 error
		mode = "text-502";
		await assert.rejects(
			() =>
				client.chat.completions
					.create({ model: "m", messages: [], stream: true })
					.withResponse(),
			(error: unknown) => {
				assert.ok(error instanceof APIError);
				assert.equal(error.status, 502);
				assert.equal(error.error, undefined);
				assert.equal(error.body, "Bad Gateway upstream");
				assert.equal(
					formatProviderError(normalizeProviderError(error)),
					"502 Bad Gateway upstream",
				);
				return true;
			},
		);

		// 4. Empty 503 error
		mode = "empty-503";
		await assert.rejects(
			() =>
				client.chat.completions
					.create({ model: "m", messages: [], stream: true })
					.withResponse(),
			(error: unknown) => {
				assert.ok(error instanceof APIError);
				assert.equal(error.status, 503);
				assert.equal(error.body, undefined);
				assert.equal(
					formatProviderError(normalizeProviderError(error)),
					"503 status code (no body)",
				);
				return true;
			},
		);

		// 5. x-should-retry: false prevents retryProviderRequest from retrying 500
		mode = "no-retry-500";
		attempts = 0;
		await assert.rejects(
			() =>
				retryProviderRequest(
					() =>
						client.chat.completions
							.create({ model: "m", messages: [], stream: true })
							.withResponse(),
					{ maxRetries: 3 },
				),
			(error: unknown) => error instanceof APIError && error.status === 500,
		);
		assert.equal(attempts, 1);
	} finally {
		await server.close();
	}
});

test("enforces requestOptions.signal aborts, requestOptions.timeout, and network error causes", async () => {
	// 1. Pre-aborted signal fails immediately without invoking fetch
	let fetchCalled = false;
	const preAbortedClient = new OpenAI({
		apiKey: "sk-abort",
		baseURL: "http://127.0.0.1:1/v1",
		fetch: async () => {
			fetchCalled = true;
			return new Response();
		},
	});
	const preController = new AbortController();
	preController.abort(new Error("cancelled early"));
	await assert.rejects(
		() =>
			preAbortedClient.chat.completions
				.create({ model: "m", messages: [] }, { signal: preController.signal })
				.withResponse(),
		(error: unknown) => error instanceof APIUserAbortError && error.status === undefined,
	);
	assert.equal(fetchCalled, false);

	// 2. Network failure carries cause and is retried by retryProviderRequest
	let networkAttempts = 0;
	const failingClient = new OpenAI({
		apiKey: "sk-net",
		baseURL: "http://127.0.0.1:1/v1",
		fetch: async () => {
			networkAttempts++;
			const rootCause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
				code: "ECONNREFUSED",
			});
			throw new TypeError("fetch failed", { cause: rootCause });
		},
	});
	await assert.rejects(
		() =>
			retryProviderRequest(
				() => failingClient.chat.completions.create({ model: "m", messages: [] }).withResponse(),
				{ maxRetries: 1 },
			),
		(error: unknown) => {
			assert.ok(error instanceof APIConnectionError);
			assert.equal(error.status, undefined);
			assert.equal(error.headers, undefined);
			assert.ok(error.cause instanceof TypeError);
			const formatted = formatProviderError(normalizeProviderError(error));
			assert.match(formatted, /Connection error\.:.*ECONNREFUSED/);
			return true;
		},
	);
	assert.equal(networkAttempts, 2);

	// 3. Timeout aborts stalled upstream and throws retryable APIConnectionTimeoutError
	const openResponses: ServerResponse[] = [];
	const stalledServer = await startServer((req, res) => {
		req.resume();
		openResponses.push(res);
	});
	try {
		const timeoutClient = new OpenAI({ apiKey: "sk-timeout", baseURL: stalledServer.baseUrl });
		await assert.rejects(
			() =>
				timeoutClient.chat.completions
					.create({ model: "m", messages: [], stream: true }, { timeout: 40 })
					.withResponse(),
			(error: unknown) =>
				error instanceof APIConnectionTimeoutError &&
				error.status === undefined &&
				error.headers === undefined &&
				/timed out/i.test(error.message),
		);

		// 4. Caller signal aborts in-flight request
		const inflightController = new AbortController();
		setTimeout(() => inflightController.abort(new Error("stop")), 25);
		await assert.rejects(
			() =>
				timeoutClient.chat.completions
					.create(
						{ model: "m", messages: [], stream: true },
						{ signal: inflightController.signal },
					)
					.withResponse(),
			(error: unknown) => error instanceof APIUserAbortError,
		);
	} finally {
		for (const res of openResponses) {
			res.destroy();
		}
		await stalledServer.close();
	}
});

test("classifies mid-stream SSE aborts and non-streaming body-read aborts as APIUserAbortError", async () => {
	const openResponses: ServerResponse[] = [];
	let mode: "sse" | "json" = "sse";
	let onHeadersSent: (() => void) | undefined;

	const server = await startServer((req, res) => {
		req.resume();
		openResponses.push(res);
		if (mode === "sse") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`data: ${JSON.stringify({ id: "chunk-1", choices: [{ delta: { content: "hello" } }] })}\n\n`,
			);
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.write('{"id":"partial"');
		onHeadersSent?.();
	});

	try {
		const client = new OpenAI({ apiKey: "sk-mid-abort", baseURL: server.baseUrl });

		// 1. Mid-stream SSE abort after yielding first chunk
		const sseAbort = new AbortController();
		const { data } = await client.chat.completions
			.create({ model: "m", messages: [], stream: true }, { signal: sseAbort.signal })
			.withResponse();

		const received: unknown[] = [];
		await assert.rejects(
			async () => {
				for await (const chunk of data as AsyncIterable<unknown>) {
					received.push(chunk);
					setTimeout(() => sseAbort.abort(new Error("cancelled mid-stream")), 15);
				}
			},
			(error: unknown) =>
				error instanceof APIUserAbortError &&
				error instanceof OpenAI.APIUserAbortError &&
				error.status === undefined,
		);
		assert.deepEqual(received, [{ id: "chunk-1", choices: [{ delta: { content: "hello" } }] }]);

		// 2. Non-streaming response.json() body-read abort after headers arrive
		mode = "json";
		const bodyAbort = new AbortController();
		onHeadersSent = () => {
			setTimeout(() => bodyAbort.abort(new Error("cancelled during body read")), 15);
		};
		await assert.rejects(
			() =>
				client.chat.completions
					.create({ model: "m", messages: [], stream: false }, { signal: bodyAbort.signal })
					.withResponse(),
			(error: unknown) =>
				error instanceof APIUserAbortError && error instanceof OpenAI.APIUserAbortError,
		);
	} finally {
		for (const res of openResponses) {
			res.destroy();
		}
		await server.close();
	}
});

test("exposes static error classes on OpenAI and fails loudly on positive maxRetries", async () => {
	assert.equal(OpenAI.OpenAIError, OpenAIError);
	assert.equal(OpenAI.APIError, APIError);
	assert.equal(OpenAI.APIConnectionError, APIConnectionError);
	assert.equal(OpenAI.APIConnectionTimeoutError, APIConnectionTimeoutError);
	assert.equal(OpenAI.APIUserAbortError, APIUserAbortError);

	const apiErr = new APIError(400, { message: "bad request" }, undefined, undefined);
	assert.ok(apiErr instanceof OpenAI.APIError);
	assert.ok(apiErr instanceof OpenAI.OpenAIError);

	// Constructor accepts maxRetries: 0 and rejects maxRetries > 0
	const zeroRetryClient = new OpenAI({
		apiKey: "sk-ok",
		maxRetries: 0,
		fetch: async () =>
			new Response(JSON.stringify({ id: "ok" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
	});
	const okResult = await zeroRetryClient.chat.completions.create(
		{ model: "m", messages: [], stream: false },
		{ maxRetries: 0 },
	);
	assert.deepEqual(okResult, { id: "ok" });

	assert.throws(
		() => new OpenAI({ apiKey: "sk-bad", maxRetries: 2 }),
		(error: unknown) =>
			error instanceof OpenAI.OpenAIError &&
			/maxRetries/.test(error.message) &&
			/retryProviderRequest/.test(error.message),
	);

	await assert.rejects(
		() =>
			zeroRetryClient.chat.completions
				.create({ model: "m", messages: [] }, { maxRetries: 1 })
				.withResponse(),
		(error: unknown) =>
			error instanceof OpenAI.OpenAIError &&
			/maxRetries/.test(error.message) &&
			/retryProviderRequest/.test(error.message),
	);
});

test("fails loudly when unimplemented OpenAI namespaces or methods are accessed", () => {
	const client = new OpenAI({ apiKey: "sk-guard" }) as unknown as Record<string, unknown>;
	assert.throws(
		() => client["responses"],
		(error: unknown) =>
			error instanceof OpenAIError &&
			/client\.responses/.test(error.message) &&
			/wrangler\.jsonc/.test(error.message),
	);
	assert.throws(
		() => client["embeddings"],
		(error: unknown) => error instanceof OpenAIError && /client\.embeddings/.test(error.message),
	);
	const chat = client["chat"] as Record<string, unknown>;
	const completions = chat["completions"] as Record<string, unknown>;
	assert.throws(
		() => completions["retrieve"],
		(error: unknown) =>
			error instanceof OpenAIError && /client\.chat\.completions\.retrieve/.test(error.message),
	);
});

test("openAICompletionsApi paired with the shim matches real openai SDK outputs for streaming and errors", async () => {
	const bundleDir = mkdtempSync(join(tmpdir(), "pig-openai-shim-parity-"));
	const bundleFile = join(bundleDir, "shimmed-openai-completions.mjs");

	await esbuild({
		stdin: {
			contents:
				'export { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";',
			resolveDir: REPO_ROOT,
			loader: "ts",
		},
		bundle: true,
		format: "esm",
		platform: "neutral",
		mainFields: ["module", "main"],
		alias: {
			openai: resolve(REPO_ROOT, "src/cloudflare/openai-shim.ts"),
		},
		outfile: bundleFile,
	});

	const shimmedMod = (await import(pathToFileURL(bundleFile).href)) as {
		openAICompletionsApi: typeof realOpenAICompletionsApi;
	};

	let scenario: "rich-stream" | "json-error" | "text-error" | "retry-429" = "rich-stream";
	let retryCount = 0;

	const sseChunk = (payload: object): string => `data: ${JSON.stringify(payload)}\n\n`;

	const server = await startServer((req, res) => {
		req.resume();
		if (scenario === "rich-stream") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				sseChunk({
					id: "chat-parity-1",
					object: "chat.completion.chunk",
					created: 0,
					model: "parity/model",
					choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Let me " }, finish_reason: null }],
				}),
			);
			res.write(
				sseChunk({
					id: "chat-parity-1",
					object: "chat.completion.chunk",
					created: 0,
					model: "parity/model",
					choices: [{ index: 0, delta: { reasoning_content: "think." }, finish_reason: null }],
				}),
			);
			res.write(
				sseChunk({
					id: "chat-parity-1",
					object: "chat.completion.chunk",
					created: 0,
					model: "parity/model",
					choices: [{ index: 0, delta: { content: "Checking " }, finish_reason: null }],
				}),
			);
			res.write(
				sseChunk({
					id: "chat-parity-1",
					object: "chat.completion.chunk",
					created: 0,
					model: "parity/model",
					choices: [{ index: 0, delta: { content: "now." }, finish_reason: null }],
				}),
			);
			res.write(
				sseChunk({
					id: "chat-parity-1",
					object: "chat.completion.chunk",
					created: 0,
					model: "parity/model",
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: 0,
										id: "call_1",
										type: "function",
										function: { name: "lookup", arguments: '{"city":' },
									},
								],
							},
							finish_reason: null,
						},
					],
				}),
			);
			res.write(
				sseChunk({
					id: "chat-parity-1",
					object: "chat.completion.chunk",
					created: 0,
					model: "parity/model",
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [{ index: 0, function: { arguments: '"Tokyo"}' } }],
							},
							finish_reason: "tool_calls",
						},
					],
				}),
			);
			res.write(
				sseChunk({
					id: "chat-parity-1",
					object: "chat.completion.chunk",
					created: 0,
					model: "parity/model",
					choices: [],
					usage: {
						prompt_tokens: 120,
						completion_tokens: 45,
						total_tokens: 165,
						prompt_tokens_details: { cached_tokens: 20 },
					},
				}),
			);
			res.write("data: [DONE]\n\n");
			res.end();
			return;
		}
		if (scenario === "json-error") {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						message: "Invalid request payload",
						type: "invalid_request_error",
						metadata: { raw: "upstream schema detail" },
					},
				}),
			);
			return;
		}
		if (scenario === "text-error") {
			res.writeHead(502, { "content-type": "text/plain" });
			res.end("Bad Gateway from edge");
			return;
		}
		retryCount++;
		if (retryCount === 1) {
			res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
			res.end(JSON.stringify({ error: { message: "Slow down" } }));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(
			sseChunk({
				id: "chat-retry",
				object: "chat.completion.chunk",
				created: 0,
				model: "parity/model",
				choices: [{ index: 0, delta: { role: "assistant", content: "recovered" }, finish_reason: "stop" }],
			}),
		);
		res.write("data: [DONE]\n\n");
		res.end();
	});

	try {
		const model: Model<Api> = {
			id: "parity/model",
			name: "Parity Model",
			api: "openai-completions",
			provider: "gateway",
			baseUrl: server.baseUrl,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4_096,
		};
		const userMsg: UserMessage = {
			role: "user",
			content: "hello",
			timestamp: 0,
		};
		const context: Context = { messages: [userMsg] };

		const makeModels = (api: ReturnType<typeof realOpenAICompletionsApi>) => {
			const models = createModels();
			models.setProvider(
				createProvider({
					id: "gateway",
					name: "Parity gateway",
					baseUrl: server.baseUrl,
					auth: {
						apiKey: {
							name: "Parity key",
							resolve: async () => ({ auth: { apiKey: "sk-parity" }, source: "test" }),
						},
					},
					models: [model],
					api,
				}),
			);
			return models;
		};

		const realModels = makeModels(realOpenAICompletionsApi());
		const shimModels = makeModels(shimmedMod.openAICompletionsApi());

		const runBoth = async (maxRetries = 0) => {
			const realResult = await realModels
				.stream(model, context, { apiKey: "sk-parity", maxRetries })
				.result();
			const shimResult = await shimModels
				.stream(model, context, { apiKey: "sk-parity", maxRetries })
				.result();
			return { realResult, shimResult };
		};

		// 1. Thinking + text + tool call + usage parity
		scenario = "rich-stream";
		const streamPair = await runBoth();
		assert.deepEqual(streamPair.shimResult.content, streamPair.realResult.content);
		assert.deepEqual(streamPair.shimResult.usage, streamPair.realResult.usage);
		assert.equal(streamPair.shimResult.stopReason, streamPair.realResult.stopReason);
		assert.equal(streamPair.shimResult.stopReason, "toolUse");
		assert.equal(streamPair.shimResult.content.length, 3);

		// 2. JSON error parity (including OpenRouter-style metadata.raw)
		scenario = "json-error";
		const jsonErrPair = await runBoth();
		assert.equal(jsonErrPair.shimResult.stopReason, jsonErrPair.realResult.stopReason);
		assert.equal(jsonErrPair.shimResult.errorMessage, jsonErrPair.realResult.errorMessage);
		assert.match(jsonErrPair.shimResult.errorMessage ?? "", /Invalid request payload/);
		assert.match(jsonErrPair.shimResult.errorMessage ?? "", /upstream schema detail/);

		// 3. Plain-text error parity
		scenario = "text-error";
		const textErrPair = await runBoth();
		assert.equal(textErrPair.shimResult.stopReason, textErrPair.realResult.stopReason);
		assert.equal(textErrPair.shimResult.errorMessage, textErrPair.realResult.errorMessage);
		assert.equal(textErrPair.shimResult.errorMessage, "502 Bad Gateway from edge");

		// 4. Retryable 429 recovery parity
		scenario = "retry-429";
		retryCount = 0;
		const realRetry = await realModels
			.stream(model, context, { apiKey: "sk-parity", maxRetries: 1 })
			.result();
		retryCount = 0;
		const shimRetry = await shimModels
			.stream(model, context, { apiKey: "sk-parity", maxRetries: 1 })
			.result();
		assert.deepEqual(shimRetry.content, realRetry.content);
		assert.equal(shimRetry.stopReason, realRetry.stopReason);
		assert.deepEqual(shimRetry.content, [{ type: "text", text: "recovered" }]);
	} finally {
		await server.close();
		rmSync(bundleDir, { recursive: true, force: true });
	}
});

test("worker esbuild bundle using wrangler.jsonc alias excludes node_modules/openai and includes openai-shim.ts", async () => {
	const wranglerConfig = JSON.parse(
		stripJsoncComments(readFileSync(resolve(REPO_ROOT, "wrangler.jsonc"), "utf8")),
	) as { alias?: Record<string, string> };
	assert.ok(wranglerConfig.alias?.["openai"], "Expected alias.openai in wrangler.jsonc");

	const resolvedAlias = Object.fromEntries(
		Object.entries(wranglerConfig.alias).map(([key, target]) => [key, resolve(REPO_ROOT, target)]),
	);
	const outDir = mkdtempSync(join(tmpdir(), "pig-cf-esbuild-meta-"));

	try {
		const result = await esbuild({
			entryPoints: [resolve(REPO_ROOT, "src/cloudflare/worker.ts")],
			bundle: true,
			metafile: true,
			format: "esm",
			platform: "neutral",
			mainFields: ["module", "main"],
			external: ["cloudflare:*", "node:*"],
			alias: resolvedAlias,
			outfile: join(outDir, "worker.js"),
		});
		const inputKeys = Object.keys(result.metafile.inputs);
		const openaiModules = inputKeys.filter((key) =>
			/(^|\/)node_modules\/openai(\/|$)/.test(key),
		);
		assert.deepEqual(
			openaiModules,
			[],
			`Expected zero node_modules/openai modules in Worker bundle, found: ${openaiModules.slice(0, 5).join(", ")}`,
		);
		assert.ok(
			inputKeys.some((key) => key.endsWith("src/cloudflare/openai-shim.ts")),
			"Expected src/cloudflare/openai-shim.ts in Worker bundle metafile",
		);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

test(
	"wrangler dry-run bundle excludes node_modules/openai and includes openai-shim.ts",
	{ skip: process.env["PIG_CF_BUNDLE_TEST"] !== "1" },
	async () => {
		const outDir = mkdtempSync(join(tmpdir(), "pig-cf-meta-"));
		const metaFile = join(outDir, "meta.json");
		const wranglerBin = resolve(REPO_ROOT, "node_modules/wrangler/bin/wrangler.js");

		try {
			await execFileAsync(
				process.execPath,
				[wranglerBin, "deploy", "--dry-run", "--outdir", outDir, "--metafile", metaFile],
				{
					cwd: REPO_ROOT,
					env: {
						...process.env,
						HOME: outDir,
						XDG_CONFIG_HOME: outDir,
					},
				},
			);
			const meta = JSON.parse(readFileSync(metaFile, "utf8")) as {
				inputs: Record<string, unknown>;
			};
			const inputKeys = Object.keys(meta.inputs);
			const openaiModules = inputKeys.filter((key) =>
				/(^|\/)node_modules\/openai(\/|$)/.test(key),
			);
			assert.deepEqual(
				openaiModules,
				[],
				`Expected zero node_modules/openai modules in Worker bundle, found: ${openaiModules.slice(0, 5).join(", ")}`,
			);
			assert.ok(
				inputKeys.some((key) => key.endsWith("src/cloudflare/openai-shim.ts")),
				"Expected src/cloudflare/openai-shim.ts in Worker bundle metafile",
			);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
);

test("parseSseEvent handles empty data, normal chunks, [DONE], malformed JSON, and inline SSE errors", () => {
	assert.deepEqual(parseSseEvent({ event: null, data: "", raw: [] }), { kind: "skip" });
	assert.deepEqual(parseSseEvent({ event: null, data: " [DONE] ", raw: [] }), { kind: "done" });
	assert.deepEqual(
		parseSseEvent({ event: null, data: '{"id":"c1","choices":[]}', raw: [] }),
		{ kind: "chunk", data: { id: "c1", choices: [] } },
	);

	assert.throws(
		() => parseSseEvent({ event: null, data: "{not valid json", raw: [] }),
		(error: unknown) =>
			error instanceof SyntaxError &&
			/malformed server-sent event JSON/.test(error.message) &&
			error.cause instanceof SyntaxError,
	);

	const headers = new Headers({ "x-request-id": "req-sse-err" });
	assert.throws(
		() =>
			parseSseEvent(
				{
					event: "error",
					data: JSON.stringify({ error: { message: "overloaded", type: "server_error" } }),
					raw: [],
				},
				headers,
			),
		(error: unknown) =>
			error instanceof APIError &&
			error.status === undefined &&
			error.requestID === "req-sse-err" &&
			error.type === "server_error" &&
			/overloaded/.test(error.message),
	);

	assert.throws(
		() =>
			parseSseEvent(
				{ event: "error", data: JSON.stringify({ message: "flat error" }), raw: [] },
				headers,
			),
		(error: unknown) =>
			error instanceof APIError &&
			error.status === undefined &&
			/flat error/.test(error.message),
	);

	assert.throws(
		() =>
			parseSseEvent(
				{
					event: null,
					data: JSON.stringify({ error: { message: "inline failure", code: "err_inline" } }),
					raw: [],
				},
				headers,
			),
		(error: unknown) =>
			error instanceof APIError &&
			error.code === "err_inline" &&
			/inline failure/.test(error.message),
	);
});

test("creating a streaming response without iterating it does not leak abort listeners", async () => {
	const controller = new AbortController();
	let addListenerCalls = 0;
	const originalAddEventListener = controller.signal.addEventListener.bind(controller.signal);
	controller.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
		addListenerCalls++;
		return originalAddEventListener(...args);
	}) as AbortSignal["addEventListener"];

	let seenFetchSignal: AbortSignal | undefined;
	const client = new OpenAI({
		apiKey: "sk-uniterated",
		baseURL: "http://127.0.0.1:1/v1",
		fetch: async (_input, init) => {
			seenFetchSignal = init?.signal ?? undefined;
			return new Response(
				new ReadableStream({
					start(streamController) {
						streamController.enqueue(
							new TextEncoder().encode(`data: ${JSON.stringify({ id: "unused" })}\n\ndata: [DONE]\n\n`),
						);
						streamController.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		},
	});

	const { response } = await client.chat.completions
		.create({ model: "m", messages: [], stream: true }, { signal: controller.signal })
		.withResponse();

	assert.equal(response.status, 200);
	assert.equal(addListenerCalls, 0);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	assert.ok(seenFetchSignal);
	assert.equal(seenFetchSignal.aborted, false);

	controller.abort(new Error("caller cancelled"));
	assert.equal(seenFetchSignal.aborted, true);
});

test("header timeout does not fire after headers arrive during slow SSE streaming", async () => {
	const server = await startServer((req, res) => {
		req.resume();
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(`data: ${JSON.stringify({ id: "chunk-1" })}\n\n`);
		setTimeout(() => {
			res.write(`data: ${JSON.stringify({ id: "chunk-2" })}\n\n`);
			res.end("data: [DONE]\n\n");
		}, 90);
	});

	try {
		const client = new OpenAI({ apiKey: "sk-slow-sse", baseURL: server.baseUrl });
		const { data, response } = await client.chat.completions
			.create({ model: "m", messages: [], stream: true }, { timeout: 35 })
			.withResponse();

		assert.equal(response.status, 200);
		const chunks: unknown[] = [];
		for await (const chunk of data as AsyncIterable<unknown>) {
			chunks.push(chunk);
		}
		assert.deepEqual(chunks, [{ id: "chunk-1" }, { id: "chunk-2" }]);
	} finally {
		await server.close();
	}
});
