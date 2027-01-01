import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { registerHooks } from "node:module";
import { readBoundedRequestBody, readBoundedStream } from "../src/bounded-body.ts";
import type { CloudflareEnv } from "../src/cloudflare/env.ts";
import {
	ILINK_MAX_SKEW_MS,
	ILINK_SIGNATURE_HEADER,
	ILINK_TIMESTAMP_HEADER,
	hasValidIlinkRequestHeaders,
	signedIlinkHeaders,
} from "../src/ilink/signing.ts";
import { hasValidWebhookSignatureHeader } from "../src/webhooks/verify-webcrypto.ts";

const CHUNK_SIZE = 64 * 1024;
const VALID_HEX_SIGNATURE = `sha256=${"a".repeat(64)}`;

interface CountingStream {
	stream: ReadableStream<Uint8Array>;
	bytesPulled: () => number;
	cancelled: () => boolean;
}

function createCountingStream(totalBytes: number, chunkSize = CHUNK_SIZE): CountingStream {
	let pulled = 0;
	let isCancelled = false;
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (pulled >= totalBytes) {
					controller.close();
					return;
				}
				const nextSize = Math.min(chunkSize, totalBytes - pulled);
				pulled += nextSize;
				controller.enqueue(new Uint8Array(nextSize));
			},
			cancel() {
				isCancelled = true;
			},
		},
		{ highWaterMark: 0 },
	);
	return {
		stream,
		bytesPulled: () => pulled,
		cancelled: () => isCancelled,
	};
}

function makeStreamingRequest(
	url: string,
	method: string,
	headers: Record<string, string>,
	stream: ReadableStream<Uint8Array>,
): Request {
	return new Request(url, {
		method,
		headers,
		body: stream,
		duplex: "half",
	} as RequestInit);
}

let workerPromise: Promise<{
	fetch: (request: Request, env: CloudflareEnv, ctx: unknown) => Promise<Response>;
}> | null = null;

async function loadWorker() {
	if (!workerPromise) {
		registerHooks({
			resolve(specifier, context, nextResolve) {
				if (specifier === "cloudflare:workers") {
					return { shortCircuit: true, url: "cloudflare:workers" };
				}
				return nextResolve(specifier, context);
			},
			load(url, context, nextLoad) {
				if (url === "cloudflare:workers") {
					return {
						shortCircuit: true,
						format: "module",
						source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
					};
				}
				return nextLoad(url, context);
			},
		});
		const workerModuleUrl = new URL("../src/cloudflare/worker.ts", import.meta.url).href;
		workerPromise = import(workerModuleUrl).then(
			(mod: { default: unknown }) =>
				mod.default as {
					fetch: (request: Request, env: CloudflareEnv, ctx: unknown) => Promise<Response>;
				},
		);
	}
	return workerPromise;
}

test("readBoundedRequestBody enforces content-length and streaming byte limits", async () => {
	// Exact limit passes across multiple chunks.
	const exact = createCountingStream(128, 32);
	const exactRes = await readBoundedRequestBody(
		makeStreamingRequest("https://pig.example/test", "POST", {}, exact.stream),
		128,
	);
	assert.equal(exactRes.ok, true);
	if (exactRes.ok) {
		assert.equal(exactRes.buffer.byteLength, 128);
	}
	assert.equal(exact.bytesPulled(), 128);
	assert.equal(exact.cancelled(), false);

	// Streaming overflow cancels reader as soon as limit is exceeded.
	const oversized = createCountingStream(1024, 64);
	const oversizedRes = await readBoundedRequestBody(
		makeStreamingRequest("https://pig.example/test", "POST", {}, oversized.stream),
		200,
	);
	assert.deepEqual(oversizedRes, { ok: false, reason: "too_large" });
	assert.equal(oversized.cancelled(), true);
	assert.ok(oversized.bytesPulled() <= 200 + 64, `pulled ${oversized.bytesPulled()} bytes`);

	// Oversized content-length rejects before pulling any bytes.
	const declaredTooLarge = createCountingStream(1024, 64);
	const declaredRes = await readBoundedRequestBody(
		makeStreamingRequest(
			"https://pig.example/test",
			"POST",
			{ "content-length": "500" },
			declaredTooLarge.stream,
		),
		200,
	);
	assert.deepEqual(declaredRes, { ok: false, reason: "too_large" });
	assert.equal(declaredTooLarge.bytesPulled(), 0);

	// Under-reported or malformed content-length still enforces streaming limit.
	const spoofedLength = createCountingStream(1024, 64);
	const spoofedRes = await readBoundedRequestBody(
		makeStreamingRequest(
			"https://pig.example/test",
			"POST",
			{ "content-length": "10" },
			spoofedLength.stream,
		),
		200,
	);
	assert.deepEqual(spoofedRes, { ok: false, reason: "too_large" });
	assert.equal(spoofedLength.cancelled(), true);
	assert.ok(spoofedLength.bytesPulled() <= 200 + 64);

	// Null body returns empty ArrayBuffer.
	const emptyRes = await readBoundedRequestBody(new Request("https://pig.example/test"), 10);
	assert.equal(emptyRes.ok, true);
	if (emptyRes.ok) {
		assert.equal(emptyRes.buffer.byteLength, 0);
	}

	// Multi-chunk body notifies onChunk in order and concatenates chunks.
	const chunkBytes = [
		Uint8Array.from([1, 2, 3, 4]),
		Uint8Array.from([5, 6, 7, 8]),
		Uint8Array.from([9, 10]),
	];
	const seenChunks: number[] = [];
	const accurateStream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunkBytes) controller.enqueue(chunk);
			controller.close();
		},
	});
	const accurateRes = await readBoundedRequestBody(
		makeStreamingRequest(
			"https://pig.example/test",
			"PUT",
			{ "content-length": "10" },
			accurateStream,
		),
		64,
		{
			onChunk: (chunk) => {
				seenChunks.push(...chunk);
			},
		},
	);
	assert.equal(accurateRes.ok, true);
	if (accurateRes.ok) {
		assert.deepEqual(Array.from(new Uint8Array(accurateRes.buffer)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	}
	assert.deepEqual(seenChunks, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

	// Spoofed large content-length (within maxBytes) with a tiny body does not pre-allocate.
	const tinyChunk = Uint8Array.from([42]);
	const tinySeen: number[] = [];
	const spoofedLargeStream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(tinyChunk);
			controller.close();
		},
	});
	const spoofedLargeRes = await readBoundedRequestBody(
		makeStreamingRequest(
			"https://pig.example/test",
			"PUT",
			{ "content-length": String(20 * 1024 * 1024) },
			spoofedLargeStream,
		),
		20 * 1024 * 1024,
		{
			onChunk: (chunk) => {
				tinySeen.push(...chunk);
			},
		},
	);
	assert.equal(spoofedLargeRes.ok, true);
	if (spoofedLargeRes.ok) {
		assert.equal(spoofedLargeRes.buffer, tinyChunk.buffer);
		assert.deepEqual(Array.from(new Uint8Array(spoofedLargeRes.buffer)), [42]);
	}
	assert.deepEqual(tinySeen, [42]);

	// Over-reported content-length with multiple small chunks returns only actual bytes received.
	const shortStream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(Uint8Array.from([11, 12]));
			controller.enqueue(Uint8Array.from([13]));
			controller.close();
		},
	});
	const shortRes = await readBoundedRequestBody(
		makeStreamingRequest(
			"https://pig.example/test",
			"PUT",
			{ "content-length": String(20 * 1024 * 1024) },
			shortStream,
		),
		20 * 1024 * 1024,
	);
	assert.equal(shortRes.ok, true);
	if (shortRes.ok) {
		assert.deepEqual(Array.from(new Uint8Array(shortRes.buffer)), [11, 12, 13]);
	}

	// Under-reported content-length still within maxBytes returns full body without truncating.
	const longerStream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(Uint8Array.from([21, 22]));
			controller.enqueue(Uint8Array.from([23, 24, 25, 26]));
			controller.close();
		},
	});
	const longerRes = await readBoundedRequestBody(
		makeStreamingRequest("https://pig.example/test", "PUT", { "content-length": "3" }, longerStream),
		64,
	);
	assert.equal(longerRes.ok, true);
	if (longerRes.ok) {
		assert.deepEqual(Array.from(new Uint8Array(longerRes.buffer)), [21, 22, 23, 24, 25, 26]);
	}
});

test("readBoundedStream supports trusted declaredLength exact, over, and under-reported cases", async () => {
	// Oversized trusted declaredLength rejects upfront and cancels without pulling bytes.
	const tooLarge = createCountingStream(1024, 64);
	const tooLargeRes = await readBoundedStream(tooLarge.stream, 200, { declaredLength: 500 });
	assert.deepEqual(tooLargeRes, { ok: false, reason: "too_large" });
	assert.equal(tooLarge.bytesPulled(), 0);
	assert.equal(tooLarge.cancelled(), true);

	// Exact trusted declaredLength across multiple chunks pre-allocates once and notifies onChunk.
	const seen: number[] = [];
	const exactStream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(Uint8Array.from([1, 2, 3, 4]));
			controller.enqueue(Uint8Array.from([5, 6, 7, 8]));
			controller.enqueue(Uint8Array.from([9, 10]));
			controller.close();
		},
	});
	const exactRes = await readBoundedStream(exactStream, 64, {
		declaredLength: 10,
		onChunk: (chunk) => {
			seen.push(...chunk);
		},
	});
	assert.equal(exactRes.ok, true);
	if (exactRes.ok) {
		assert.deepEqual(Array.from(new Uint8Array(exactRes.buffer)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	}
	assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

	// Over-reported trusted declaredLength trims to actual bytes received.
	const overStream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(Uint8Array.from([11, 12]));
			controller.enqueue(Uint8Array.from([13]));
			controller.close();
		},
	});
	const overRes = await readBoundedStream(overStream, 64, { declaredLength: 20 });
	assert.equal(overRes.ok, true);
	if (overRes.ok) {
		assert.deepEqual(Array.from(new Uint8Array(overRes.buffer)), [11, 12, 13]);
	}

	// Under-reported trusted declaredLength within maxBytes falls back cleanly without truncating.
	const underStream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(Uint8Array.from([21, 22]));
			controller.enqueue(Uint8Array.from([23, 24, 25, 26]));
			controller.close();
		},
	});
	const underRes = await readBoundedStream(underStream, 64, { declaredLength: 3 });
	assert.equal(underRes.ok, true);
	if (underRes.ok) {
		assert.deepEqual(Array.from(new Uint8Array(underRes.buffer)), [21, 22, 23, 24, 25, 26]);
	}

	// Under-reported trusted declaredLength that exceeds maxBytes still cancels and returns too_large.
	const overflow = createCountingStream(1024, 64);
	const overflowRes = await readBoundedStream(overflow.stream, 200, { declaredLength: 100 });
	assert.deepEqual(overflowRes, { ok: false, reason: "too_large" });
	assert.equal(overflow.cancelled(), true);
	assert.ok(overflow.bytesPulled() <= 200 + 64, `pulled ${overflow.bytesPulled()} bytes`);
});

test("pre-read header validation helpers check format and skew", () => {
	assert.equal(hasValidWebhookSignatureHeader(VALID_HEX_SIGNATURE), true);
	assert.equal(hasValidWebhookSignatureHeader(`  ${VALID_HEX_SIGNATURE}  `), true);
	assert.equal(hasValidWebhookSignatureHeader(null), false);
	assert.equal(hasValidWebhookSignatureHeader(""), false);
	assert.equal(hasValidWebhookSignatureHeader("sha256=not-hex"), false);
	assert.equal(hasValidWebhookSignatureHeader(VALID_HEX_SIGNATURE.toUpperCase()), false);

	const now = 1_700_000_000_000;
	assert.equal(
		hasValidIlinkRequestHeaders({
			timestamp: String(now),
			signature: VALID_HEX_SIGNATURE,
			now,
		}),
		true,
	);
	assert.equal(
		hasValidIlinkRequestHeaders({
			timestamp: String(now - ILINK_MAX_SKEW_MS - 1),
			signature: VALID_HEX_SIGNATURE,
			now,
		}),
		false,
	);
	assert.equal(
		hasValidIlinkRequestHeaders({
			timestamp: "not-a-number",
			signature: VALID_HEX_SIGNATURE,
			now,
		}),
		false,
	);
	assert.equal(
		hasValidIlinkRequestHeaders({
			timestamp: String(now),
			signature: "sha256=short",
			now,
		}),
		false,
	);
});

test("worker.fetch enforces pre-auth checks and bounded streaming reads on /api/github/webhooks", async () => {
	const worker = await loadWorker();
	const admitted: Array<{ repo: string; body: string }> = [];
	const secret = "webhook-secret";
	const env = {
		PIG_WEBHOOK_SECRET: secret,
		PIG_GITHUB_APP_ID: "1",
		PIG_GITHUB_PRIVATE_KEY: "unused",
		REPOS: {
			idFromName: (name: string) => name,
			get: (repo: string) => ({
				fetch: async (_input: string, init?: { body?: string }) => {
					admitted.push({ repo, body: String(init?.body ?? "") });
					return Response.json({ ok: true, jobId: "job-1" }, { status: 202 });
				},
			}),
		},
	} as unknown as CloudflareEnv;

	// 1. Missing x-hub-signature-256 -> 401 and 0 bytes pulled.
	const unauthStream = createCountingStream(12 * 1024 * 1024);
	const unauthRes = await worker.fetch(
		makeStreamingRequest("https://pig.example/api/github/webhooks", "POST", {}, unauthStream.stream),
		env,
		{},
	);
	assert.equal(unauthRes.status, 401);
	assert.equal(unauthStream.bytesPulled(), 0);

	// 2. Malformed x-hub-signature-256 -> 401 and 0 bytes pulled.
	const malformedStream = createCountingStream(12 * 1024 * 1024);
	const malformedRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/github/webhooks",
			"POST",
			{ "x-hub-signature-256": "sha256=bad" },
			malformedStream.stream,
		),
		env,
		{},
	);
	assert.equal(malformedRes.status, 401);
	assert.equal(malformedStream.bytesPulled(), 0);

	// 3. Syntactically valid header + 12 MiB streaming body -> cancels at >10 MiB and returns 413.
	const limitBytes = 10 * 1024 * 1024;
	const oversizedStream = createCountingStream(12 * 1024 * 1024);
	const oversizedRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/github/webhooks",
			"POST",
			{ "x-hub-signature-256": VALID_HEX_SIGNATURE },
			oversizedStream.stream,
		),
		env,
		{},
	);
	assert.equal(oversizedRes.status, 413);
	assert.equal(oversizedStream.cancelled(), true);
	assert.ok(
		oversizedStream.bytesPulled() <= limitBytes + CHUNK_SIZE,
		`pulled ${oversizedStream.bytesPulled()} bytes`,
	);

	// 4. Syntactically valid header + oversized content-length -> 413 and 0 bytes pulled.
	const declaredStream = createCountingStream(12 * 1024 * 1024);
	const declaredRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/github/webhooks",
			"POST",
			{
				"x-hub-signature-256": VALID_HEX_SIGNATURE,
				"content-length": String(12 * 1024 * 1024),
			},
			declaredStream.stream,
		),
		env,
		{},
	);
	assert.equal(declaredRes.status, 413);
	assert.equal(declaredStream.bytesPulled(), 0);

	// 5. Valid signed actionable webhook under limit succeeds.
	const payload = JSON.stringify({
		action: "created",
		repository: { full_name: "acme/app" },
		installation: { id: 42 },
		issue: {
			number: 7,
			title: "Fix bug",
			body: "Details",
			user: { login: "alice" },
		},
		comment: {
			id: 1001,
			body: "@pig fix the parser",
			user: { login: "alice", type: "User" },
		},
	});
	const sig = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
	const okRes = await worker.fetch(
		new Request("https://pig.example/api/github/webhooks", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hub-signature-256": sig,
				"x-github-event": "issue_comment",
				"x-github-delivery": "delivery-1",
			},
			body: payload,
		}),
		env,
		{},
	);
	assert.equal(okRes.status, 202);
	assert.equal(admitted.length, 1);
	assert.equal(admitted[0]?.repo, "acme/app");
});

test("worker.fetch enforces pre-auth checks and bounded streaming reads on iLink updates and media routes", async () => {
	const worker = await loadWorker();
	const secret = "ilink-secret";
	const storedMedia = new Map<string, { body: ArrayBuffer; contentType: string }>();
	const forwardedUpdates: string[] = [];

	const env = {
		PIG_WEBHOOK_SECRET: "unused",
		PIG_GITHUB_APP_ID: "1",
		PIG_GITHUB_PRIVATE_KEY: "unused",
		PIG_ILINK_SECRET: secret,
		REPOS: {} as CloudflareEnv["REPOS"],
		ILINK: {
			idFromName: (name: string) => name,
			get: () => ({
				fetch: async (req: Request) => {
					forwardedUpdates.push(await req.text());
					return Response.json({ ok: true });
				},
			}),
		},
		ILINK_MEDIA: {
			put: async (
				key: string,
				data: ArrayBuffer,
				opts?: { httpMetadata?: { contentType?: string } },
			) => {
				storedMedia.set(key, {
					body: data,
					contentType: opts?.httpMetadata?.contentType ?? "application/octet-stream",
				});
			},
			get: async (key: string) => {
				const item = storedMedia.get(key);
				if (!item) return null;
				const bytes = new Uint8Array(item.body);
				return {
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(bytes);
							controller.close();
						},
					}),
					size: item.body.byteLength,
					arrayBuffer: async () => {
						throw new Error("r2MediaStore.get must stream body instead of calling arrayBuffer()");
					},
					httpMetadata: { contentType: item.contentType },
				};
			},
		},
	} as unknown as CloudflareEnv;

	const now = Date.now();
	const validSyntaxHeaders = {
		[ILINK_TIMESTAMP_HEADER]: String(now),
		[ILINK_SIGNATURE_HEADER]: VALID_HEX_SIGNATURE,
	};
	const expiredHeaders = {
		[ILINK_TIMESTAMP_HEADER]: String(now - ILINK_MAX_SKEW_MS - 10_000),
		[ILINK_SIGNATURE_HEADER]: VALID_HEX_SIGNATURE,
	};

	// --- POST /api/ilink/acct1/updates ---
	// 1. Missing iLink headers -> 401 and 0 bytes pulled.
	const updatesNoAuth = createCountingStream(2 * 1024 * 1024);
	const updatesNoAuthRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/ilink/acct1/updates",
			"POST",
			{},
			updatesNoAuth.stream,
		),
		env,
		{},
	);
	assert.equal(updatesNoAuthRes.status, 401);
	assert.equal(updatesNoAuth.bytesPulled(), 0);

	// 2. Expired timestamp -> 401 and 0 bytes pulled.
	const updatesExpired = createCountingStream(2 * 1024 * 1024);
	const updatesExpiredRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/ilink/acct1/updates",
			"POST",
			expiredHeaders,
			updatesExpired.stream,
		),
		env,
		{},
	);
	assert.equal(updatesExpiredRes.status, 401);
	assert.equal(updatesExpired.bytesPulled(), 0);

	// 3. Valid headers + 2 MiB streaming body -> cancels at >1 MiB and returns 413.
	const updatesOversized = createCountingStream(2 * 1024 * 1024);
	const updatesOversizedRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/ilink/acct1/updates",
			"POST",
			validSyntaxHeaders,
			updatesOversized.stream,
		),
		env,
		{},
	);
	assert.equal(updatesOversizedRes.status, 413);
	assert.equal(updatesOversized.cancelled(), true);
	assert.ok(
		updatesOversized.bytesPulled() <= 1024 * 1024 + CHUNK_SIZE,
		`pulled ${updatesOversized.bytesPulled()} bytes`,
	);

	// 4. Valid signed update succeeds.
	const updateBody = JSON.stringify({ cursor: "a", nextCursor: "b", messages: [] });
	const updateSignedHeaders = await signedIlinkHeaders(
		secret,
		{ method: "POST", path: "/api/ilink/acct1/updates", body: updateBody },
		Date.now(),
	);
	const updatesOkRes = await worker.fetch(
		new Request("https://pig.example/api/ilink/acct1/updates", {
			method: "POST",
			headers: { "content-type": "application/json", ...updateSignedHeaders },
			body: updateBody,
		}),
		env,
		{},
	);
	assert.equal(updatesOkRes.status, 200);
	assert.deepEqual(forwardedUpdates, [updateBody]);

	// --- PUT /api/ilink/acct1/media/blob.bin ---
	// 1. Missing iLink headers -> 401 and 0 bytes pulled.
	const mediaNoAuth = createCountingStream(22 * 1024 * 1024);
	const mediaNoAuthRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/ilink/acct1/media/blob.bin",
			"PUT",
			{},
			mediaNoAuth.stream,
		),
		env,
		{},
	);
	assert.equal(mediaNoAuthRes.status, 401);
	assert.equal(mediaNoAuth.bytesPulled(), 0);

	// 2. Expired timestamp -> 401 and 0 bytes pulled.
	const mediaExpired = createCountingStream(22 * 1024 * 1024);
	const mediaExpiredRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/ilink/acct1/media/blob.bin",
			"PUT",
			expiredHeaders,
			mediaExpired.stream,
		),
		env,
		{},
	);
	assert.equal(mediaExpiredRes.status, 401);
	assert.equal(mediaExpired.bytesPulled(), 0);

	// 3. Valid headers + 22 MiB streaming body -> cancels at >20 MiB and returns 413.
	const mediaOversized = createCountingStream(22 * 1024 * 1024);
	const mediaOversizedRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/ilink/acct1/media/blob.bin",
			"PUT",
			validSyntaxHeaders,
			mediaOversized.stream,
		),
		env,
		{},
	);
	assert.equal(mediaOversizedRes.status, 413);
	assert.equal(mediaOversized.cancelled(), true);
	assert.ok(
		mediaOversized.bytesPulled() <= 20 * 1024 * 1024 + CHUNK_SIZE,
		`pulled ${mediaOversized.bytesPulled()} bytes`,
	);

	// 4. Valid signed media upload succeeds.
	const mediaPayload = new Uint8Array([1, 2, 3, 4]);
	const mediaSignedHeaders = await signedIlinkHeaders(
		secret,
		{ method: "PUT", path: "/api/ilink/acct1/media/blob.bin", body: mediaPayload },
		Date.now(),
	);
	const mediaOkRes = await worker.fetch(
		new Request("https://pig.example/api/ilink/acct1/media/blob.bin", {
			method: "PUT",
			headers: { "content-type": "application/octet-stream", ...mediaSignedHeaders },
			body: mediaPayload,
		}),
		env,
		{},
	);
	assert.equal(mediaOkRes.status, 200);
	assert.equal(storedMedia.get("acct1/blob.bin")?.body.byteLength, 4);

	// 5. Invalid signature on PUT returns 401 and does not overwrite R2.
	const badSigRes = await worker.fetch(
		new Request("https://pig.example/api/ilink/acct1/media/bad.bin", {
			method: "PUT",
			headers: { "content-type": "application/octet-stream", ...validSyntaxHeaders },
			body: new Uint8Array([9, 8, 7]),
		}),
		env,
		{},
	);
	assert.equal(badSigRes.status, 401);
	assert.equal(storedMedia.has("acct1/bad.bin"), false);

	// 6. Signed GET streams R2ObjectBody.body directly without calling arrayBuffer().
	const mediaGetHeaders = await signedIlinkHeaders(
		secret,
		{ method: "GET", path: "/api/ilink/acct1/media/blob.bin", body: "" },
		Date.now(),
	);
	const mediaGetRes = await worker.fetch(
		new Request("https://pig.example/api/ilink/acct1/media/blob.bin", {
			method: "GET",
			headers: mediaGetHeaders,
		}),
		env,
		{},
	);
	assert.equal(mediaGetRes.status, 200);
	assert.equal(mediaGetRes.headers.get("content-type"), "application/octet-stream");
	assert.equal(mediaGetRes.headers.get("cache-control"), "private, max-age=3600");
	assert.deepEqual(Array.from(new Uint8Array(await mediaGetRes.arrayBuffer())), [1, 2, 3, 4]);
});

test("worker.fetch enforces auth, method checks, bounded reads, and JSON validation on /api/dispatch and /api/jobs", async () => {
	const worker = await loadWorker();
	const dispatched: Array<{ repo: string; body: string }> = [];
	const adminToken = "admin-secret";
	const makeEnv = (token: string | undefined) =>
		({
			PIG_WEBHOOK_SECRET: "unused",
			PIG_GITHUB_APP_ID: "1",
			PIG_GITHUB_PRIVATE_KEY: "unused",
			...(token !== undefined ? { PIG_ADMIN_TOKEN: token } : {}),
			REPOS: {
				idFromName: (name: string) => name,
				get: (repo: string) => ({
					fetch: async (_input: string, init?: { body?: string }) => {
						dispatched.push({ repo, body: String(init?.body ?? "") });
						return Response.json({ ok: true, jobId: "job-42" }, { status: 202 });
					},
				}),
			},
		}) as unknown as CloudflareEnv;

	const env = makeEnv(adminToken);

	// 1. Unconfigured admin token -> 404 and 0 bytes pulled.
	const unconfiguredStream = createCountingStream(12 * 1024 * 1024);
	const unconfiguredRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/dispatch",
			"POST",
			{ authorization: `Bearer ${adminToken}` },
			unconfiguredStream.stream,
		),
		makeEnv(undefined),
		{},
	);
	assert.equal(unconfiguredRes.status, 404);
	assert.equal(unconfiguredStream.bytesPulled(), 0);

	// 2. Missing / wrong bearer token -> 401 and 0 bytes pulled.
	const unauthStream = createCountingStream(12 * 1024 * 1024);
	const unauthRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/dispatch",
			"POST",
			{ authorization: "Bearer wrong-token" },
			unauthStream.stream,
		),
		env,
		{},
	);
	assert.equal(unauthRes.status, 401);
	assert.equal(unauthStream.bytesPulled(), 0);

	// 3. Non-POST /api/dispatch -> 405.
	for (const method of ["GET", "PUT", "DELETE"]) {
		const res = await worker.fetch(
			new Request("https://pig.example/api/dispatch", {
				method,
				headers: { authorization: `Bearer ${adminToken}` },
			}),
			env,
			{},
		);
		assert.equal(res.status, 405);
		assert.deepEqual(await res.json(), { error: "method not allowed" });
	}

	// 4. Non-GET /api/jobs (with or without dispatchKey, and /api/jobs/:id) -> 405.
	for (const path of [
		"/api/jobs?repo=acme/app",
		"/api/jobs?dispatchKey=k1&repo=acme/app",
		"/api/jobs/job-42?repo=acme/app",
	]) {
		for (const method of ["POST", "DELETE"]) {
			const res = await worker.fetch(
				new Request(`https://pig.example${path}`, {
					method,
					headers: { authorization: `Bearer ${adminToken}` },
				}),
				env,
				{},
			);
			assert.equal(res.status, 405);
			assert.deepEqual(await res.json(), { error: "method not allowed" });
		}
	}

	// 5. Oversized content-length on /api/dispatch -> 413 and 0 bytes pulled.
	const declaredStream = createCountingStream(12 * 1024 * 1024);
	const declaredRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/dispatch",
			"POST",
			{
				authorization: `Bearer ${adminToken}`,
				"content-length": String(12 * 1024 * 1024),
			},
			declaredStream.stream,
		),
		env,
		{},
	);
	assert.equal(declaredRes.status, 413);
	assert.deepEqual(await declaredRes.json(), { error: "payload too large" });
	assert.equal(declaredStream.bytesPulled(), 0);

	// 6. Oversized streaming body on /api/dispatch -> cancels at >10 MiB and returns 413.
	const limitBytes = 10 * 1024 * 1024;
	const oversizedStream = createCountingStream(12 * 1024 * 1024);
	const oversizedRes = await worker.fetch(
		makeStreamingRequest(
			"https://pig.example/api/dispatch",
			"POST",
			{ authorization: `Bearer ${adminToken}` },
			oversizedStream.stream,
		),
		env,
		{},
	);
	assert.equal(oversizedRes.status, 413);
	assert.deepEqual(await oversizedRes.json(), { error: "payload too large" });
	assert.equal(oversizedStream.cancelled(), true);
	assert.ok(
		oversizedStream.bytesPulled() <= limitBytes + CHUNK_SIZE,
		`pulled ${oversizedStream.bytesPulled()} bytes`,
	);

	// 7. Malformed JSON on /api/dispatch -> 400 with invalid JSON body (not 500).
	const malformedRes = await worker.fetch(
		new Request("https://pig.example/api/dispatch", {
			method: "POST",
			headers: {
				authorization: `Bearer ${adminToken}`,
				"content-type": "application/json",
			},
			body: "{malformed",
		}),
		env,
		{},
	);
	assert.equal(malformedRes.status, 400);
	assert.deepEqual(await malformedRes.json(), { error: "invalid JSON body" });

	// 8. Valid dispatch payload succeeds and forwards to the repo DO.
	const okRes = await worker.fetch(
		new Request("https://pig.example/api/dispatch", {
			method: "POST",
			headers: {
				authorization: `Bearer ${adminToken}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				capability: "pig.work",
				params: { repo: "Acme/App", instructions: "Add tests" },
				dispatchKey: "console-42",
				actor: "alice",
			}),
		}),
		env,
		{},
	);
	assert.equal(okRes.status, 202);
	assert.equal(dispatched.length, 1);
	assert.equal(dispatched[0]?.repo, "acme/app");
});
