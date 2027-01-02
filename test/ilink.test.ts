import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { DispatchPlanInput } from "../src/dispatch/plan.ts";
import type { CloudflareEnv } from "../src/cloudflare/env.ts";
import {
	DEFAULT_ILINK_COALESCE_MS,
	DEFAULT_ILINK_MEDIA_COALESCE_MS,
	cloudflareIlinkConfig,
} from "../src/cloudflare/ilink-config.ts";
import { isAllowedPeer, type IlinkMediaStore } from "../src/ilink/contracts.ts";
import { createIlinkGitHubTools, type IlinkGitHubBridge } from "../src/ilink/github-tools.ts";
import {
	ILINK_ROUTE_PREFIX,
	handleIlinkDoRequest,
	ilinkDoRequest,
	routeIlinkRequest,
} from "../src/ilink/http.ts";
import {
	formatForWechat,
	isInboundMessage,
	normalizeInbound,
	splitForWechat,
	type IlinkInboundMessage,
} from "../src/ilink/messages.ts";
import {
	ILINK_CLIENT_VERSION,
	ILINK_DEFAULT_BASE_URL,
	ILINK_NOT_TAKEN_CODE,
	ILINK_SESSION_EXPIRED_CODE,
	IlinkApiError,
	IlinkClient,
	IlinkItemType,
	IlinkMessageType,
	parseIlinkJson,
} from "../src/ilink/protocol.ts";
import { runIlinkLogin } from "../src/ilink/relay/login.ts";
import {
	decryptIlinkMedia,
	detectMediaFormat,
	downloadAndDecryptMedia,
	encryptIlinkMedia,
	isTrustedIlinkMediaUrl,
	parseIlinkAesKey,
	randomMediaKey,
} from "../src/ilink/relay/media-crypto.ts";
import { startRelay } from "../src/ilink/relay/relay.ts";
import { IlinkWorkerClient } from "../src/ilink/relay/worker-client.ts";
import {
	DEFAULT_ILINK_INSTRUCTIONS,
	createIlinkRuntime,
	type IlinkRuntime,
} from "../src/ilink/runtime.ts";
import {
	IlinkDeliveryError,
	OutboundRelaySender,
	OutboxBridge,
	RelaySender,
	type IlinkSender,
	type IlinkTextDelivery,
	type IlinkTypingUpdate,
} from "../src/ilink/sender.ts";
import {
	ILINK_SIGNATURE_HEADER,
	ILINK_TIMESTAMP_HEADER,
	signedIlinkHeaders,
	verifyIlinkRequest,
} from "../src/ilink/signing.ts";
import { ILINK_HELP_TEXT, buildUserInput } from "../src/ilink/turn-task.ts";
import { createIlinkWebTools } from "../src/ilink/web-tools.ts";
import type { Logger } from "../src/logger.ts";

function silentLogger(): Logger {
	const logger: Logger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => logger,
	};
	return logger;
}

function makeMessage(overrides: Partial<IlinkInboundMessage> = {}): IlinkInboundMessage {
	return {
		messageId: "msg-1",
		fromUserId: "alice@im.wechat",
		contextToken: "ctx-1",
		createdAt: 1_700_000_000_000,
		text: "你好",
		kinds: ["text"],
		...overrides,
	};
}

class RecordingSender implements IlinkSender {
	readonly texts: IlinkTextDelivery[] = [];
	readonly typings: IlinkTypingUpdate[] = [];
	failOnceAtIndex: number | null = null;
	private failedOnce = false;

	async sendText(delivery: IlinkTextDelivery): Promise<void> {
		if (
			this.failOnceAtIndex !== null &&
			!this.failedOnce &&
			delivery.clientId.endsWith(`-${this.failOnceAtIndex}`)
		) {
			this.failedOnce = true;
			throw new IlinkDeliveryError("transient relay 502", true);
		}
		this.texts.push(delivery);
	}

	async setTyping(update: IlinkTypingUpdate): Promise<void> {
		this.typings.push(update);
	}
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("Timed out waiting for condition");
}

function readNodeBody(request: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});
}

async function startNodeServer(
	handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
	const server = createServer((req, res) => {
		handler(req, res).catch((error) => {
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: String(error) }));
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	assert(typeof address === "object" && address !== null);
	return {
		url: `http://127.0.0.1:${address.port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

test("IlinkClient handles QR login, getUpdates, sendText, typing, and session expiry", async () => {
	const seen: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
	let mode: "ok" | "expired" | "timeout" = "ok";

	const mockFetch: typeof fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input.toString();
		const headers = new Headers(init?.headers);
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
		seen.push({ url, method: init?.method ?? "GET", headers, body });

		if (url.includes("/ilink/bot/get_bot_qrcode")) {
			return Response.json({
				ret: 0,
				qrcode: "qrc-123",
				qrcode_img_content: "https://weixin.qq.com/x/demo",
			});
		}
		if (url.includes("/ilink/bot/get_qrcode_status")) {
			return Response.json({
				status: "confirmed",
				bot_token: "tok-abc",
				ilink_bot_id: "bot@im.bot",
				ilink_user_id: "owner@im.wechat",
				baseurl: "https://ilinkai.weixin.qq.com",
			});
		}
		if (url.includes("/ilink/bot/getupdates")) {
			if (mode === "expired") {
				return Response.json({ errcode: ILINK_SESSION_EXPIRED_CODE, errmsg: "session expired" });
			}
			if (mode === "timeout") {
				const err = new Error("timed out");
				err.name = "TimeoutError";
				throw err;
			}
			return Response.json({
				ret: 0,
				msgs: [{ message_id: 42, from_user_id: "owner@im.wechat", item_list: [] }],
				get_updates_buf: "cursor-2",
				longpolling_timeout_ms: 40_000,
			});
		}
		if (url.includes("/ilink/bot/getconfig")) {
			return Response.json({ ret: 0, typing_ticket: "ticket-9" });
		}
		if (url.includes("/ilink/bot/sendmessage")) {
			return Response.json({ ret: 0, message_id: "7532662779407740041" });
		}
		return Response.json({ ret: 0 });
	};

	const anon = new IlinkClient({ fetch: mockFetch });
	const qr = await anon.getBotQrCode();
	assert.deepEqual(qr, { qrcode: "qrc-123", qrcodeImageContent: "https://weixin.qq.com/x/demo" });
	const status = await anon.getQrCodeStatus("qrc-123");
	assert.equal(status.status, "confirmed");
	if (status.status === "confirmed") {
		assert.equal(status.botToken, "tok-abc");
		assert.equal(status.botId, "bot@im.bot");
		assert.equal(status.userId, "owner@im.wechat");
	}

	const client = IlinkClient.withCredentials(
		{ botToken: "tok-abc", baseUrl: ILINK_DEFAULT_BASE_URL },
		{ fetch: mockFetch },
	);
	const updates = await client.getUpdates("cursor-1");
	assert.equal(updates.cursor, "cursor-2");
	assert.equal(updates.longPollMs, 40_000);
	assert.equal(updates.messages.length, 1);

	const pollCall = seen.find((c) => c.url.includes("getupdates"));
	assert(pollCall);
	assert.equal(pollCall.headers.get("authorizationtype"), "ilink_bot_token");
	assert.equal(pollCall.headers.get("authorization"), "Bearer tok-abc");
	const uinHeader = pollCall.headers.get("x-wechat-uin");
	assert(uinHeader && /^\d+$/.test(atob(uinHeader)));

	await client.sendText({
		toUserId: "owner@im.wechat",
		contextToken: "ctx-1",
		text: "hello",
		clientId: "pig-1-0",
	});
	const ticket = await client.getTypingTicket("owner@im.wechat", "ctx-1");
	assert.equal(ticket, "ticket-9");
	await client.sendTyping("owner@im.wechat", "ticket-9", true);

	mode = "timeout";
	const empty = await client.getUpdates("cursor-2");
	assert.deepEqual(empty.messages, []);
	assert.equal(empty.cursor, "cursor-2");

	mode = "expired";
	await assert.rejects(
		() => client.getUpdates("cursor-2"),
		(error: unknown) => error instanceof IlinkApiError && error.sessionExpired,
	);
});

test("normalizes inbound messages, formats markdown, and chunks replies", () => {
	assert.deepEqual(
		normalizeInbound({ message_type: IlinkMessageType.bot, from_user_id: "b", message_id: "1" }, 100),
		{ kind: "skip", reason: "bot message" },
	);
	assert.deepEqual(
		normalizeInbound({ group_id: "grp-1", from_user_id: "u", message_id: "1" }, 100),
		{ kind: "skip", reason: "group message" },
	);

	const normalized = normalizeInbound(
		{
			message_id: 99,
			from_user_id: "alice@im.wechat",
			context_token: "ctx-99",
			create_time_ms: 12345,
			message_type: IlinkMessageType.user,
			item_list: [
				{
					type: IlinkItemType.text,
					text_item: { text: "看一下这个" },
					ref_msg: {
						title: "原消息",
						message_item: { type: IlinkItemType.text, text_item: { text: "报错了" } },
					},
				},
				{ type: IlinkItemType.voice, voice_item: { text: "语音转文字" } },
				{ type: IlinkItemType.file, file_item: { file_name: "spec.md" } },
				{ type: IlinkItemType.image },
			],
		},
		999,
	);
	assert.equal(normalized.kind, "message");
	if (normalized.kind === "message") {
		assert.equal(isInboundMessage(normalized.message), true);
		assert.equal(normalized.message.messageId, "99");
		assert.equal(normalized.message.contextToken, "ctx-99");
		assert.match(normalized.message.text, /> 原消息 报错了/);
		assert.match(normalized.message.text, /看一下这个/);
		assert.match(normalized.message.text, /语音转文字/);
		assert.match(normalized.message.text, /\[文件: spec.md\]/);
		assert.match(normalized.message.text, /\[图片\]/);
		assert.deepEqual(normalized.message.kinds, ["text", "voice", "file", "image"]);
	}

	assert.equal(isInboundMessage({ messageId: "", fromUserId: "u" }), false);

	const plain = formatForWechat(
		"## 标题\n\n**加粗** 和 `code` 以及 [链接](https://example.com)\n- 第一项\n```ts\nconst x = 1;\n```",
	);
	assert.equal(plain, "标题\n\n加粗 和 code 以及 链接 (https://example.com)\n• 第一项\nconst x = 1;");

	const chunks = splitForWechat("a".repeat(25) + "\n\n" + "b".repeat(25) + "\n\n" + "c".repeat(25), 30, 2);
	assert.equal(chunks.length, 2);
	assert.equal(chunks[0], "a".repeat(25));
	assert.match(chunks[1] ?? "", /（回复过长，已截断）$/);
});

test("request signing verifies valid requests and rejects tampered or stale ones", async () => {
	const secret = "top-secret-key";
	const now = 1_700_000_000_000;
	const body = JSON.stringify({ hello: "world" });
	const headers = await signedIlinkHeaders(secret, { method: "POST", path: "/api/ilink/default/updates", body }, now);

	assert.equal(
		await verifyIlinkRequest(secret, {
			method: "POST",
			path: "/api/ilink/default/updates",
			body,
			timestamp: headers[ILINK_TIMESTAMP_HEADER] ?? null,
			signature: headers[ILINK_SIGNATURE_HEADER] ?? null,
			now: now + 30_000,
		}),
		true,
	);
	assert.equal(
		await verifyIlinkRequest(secret, {
			method: "POST",
			path: "/api/ilink/default/updates",
			body: `${body} `,
			timestamp: headers[ILINK_TIMESTAMP_HEADER] ?? null,
			signature: headers[ILINK_SIGNATURE_HEADER] ?? null,
			now,
		}),
		false,
	);
	assert.equal(
		await verifyIlinkRequest(secret, {
			method: "POST",
			path: "/api/ilink/default/updates",
			body,
			timestamp: headers[ILINK_TIMESTAMP_HEADER] ?? null,
			signature: headers[ILINK_SIGNATURE_HEADER] ?? null,
			now: now + 10 * 60_000,
		}),
		false,
	);
	assert.equal(
		await verifyIlinkRequest("wrong-secret", {
			method: "POST",
			path: "/api/ilink/default/updates",
			body,
			timestamp: headers[ILINK_TIMESTAMP_HEADER] ?? null,
			signature: headers[ILINK_SIGNATURE_HEADER] ?? null,
			now,
		}),
		false,
	);
});

test("allowlist checks owner-only default, explicit list, and wildcard", () => {
	assert.equal(isAllowedPeer("owner@im.wechat", null, "owner@im.wechat"), true);
	assert.equal(isAllowedPeer("stranger@im.wechat", null, "owner@im.wechat"), false);
	assert.equal(isAllowedPeer("stranger@im.wechat", null, null), false);
	assert.equal(isAllowedPeer("bob@im.wechat", ["alice@im.wechat", "bob@im.wechat"], "owner@im.wechat"), true);
	assert.equal(isAllowedPeer("carol@im.wechat", ["alice@im.wechat"], "owner@im.wechat"), false);
	assert.equal(isAllowedPeer("anyone@im.wechat", "*", null), true);
});

test("durable runtime deduplicates messages, chains turns, handles /help and /new, and recovers across reopen", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-ilink-"));
	const dbPath = join(dir, "ilink.sqlite");
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage("第一轮回复"),
		fauxAssistantMessage("第二轮回复"),
		fauxAssistantMessage("重置后的回复"),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const sender = new RecordingSender();

	const createHost = async () =>
		createIlinkRuntime({
			storage: await openNodeSqliteStorage(dbPath, { prefix: "ilink_" }),
			models,
			sender,
			config: {
				modelSpec: "faux/faux-1",
				thinking: null,
				instructions: DEFAULT_ILINK_INSTRUCTIONS,
				allowedUsers: null,
				maxTurns: 4,
				turnTimeoutMs: 10_000,
				maxDeliveryAttempts: 3,
			},
			logger: silentLogger(),
			retryDelayMs: () => 20,
		});

	try {
		let runtime = await createHost();
		try {
			await runtime.setCredentials({
				botToken: "tok-1",
				baseUrl: ILINK_DEFAULT_BASE_URL,
				botId: "bot@im.bot",
				ownerUserId: "alice@im.wechat",
			});

			// Batch with owner message + stranger message + duplicate message
			const first = await runtime.admitUpdates({
				cursor: "",
				nextCursor: "c1",
				messages: [
					makeMessage({ messageId: "m1", fromUserId: "alice@im.wechat", text: "你好", createdAt: 100 }),
					makeMessage({ messageId: "m1", fromUserId: "alice@im.wechat", text: "你好", createdAt: 100 }),
					makeMessage({ messageId: "m2", fromUserId: "stranger@im.wechat", text: "越权", createdAt: 101 }),
				],
			});
			assert.deepEqual(first, {
				admitted: 1,
				duplicates: 1,
				ignored: 1,
				cursorAccepted: true,
				cursor: "c1",
			});

			await waitUntil(() => sender.texts.length === 1);
			assert.equal(sender.texts[0]?.text, "第一轮回复");
			assert.equal(sender.texts[0]?.contextToken, "ctx-1");

			// Stale cursor is rejected for cursor advance, but new message is still admitted
			const stale = await runtime.admitUpdates({
				cursor: "",
				nextCursor: "c-stale",
				messages: [
					makeMessage({ messageId: "m3", fromUserId: "alice@im.wechat", text: "/help", contextToken: "ctx-2", createdAt: 200 }),
				],
			});
			assert.equal(stale.admitted, 1);
			assert.equal(stale.cursorAccepted, false);
			assert.equal(stale.cursor, "c1");

			await waitUntil(() => sender.texts.length === 2);
			assert.equal(sender.texts[1]?.text, ILINK_HELP_TEXT);
			assert.equal(sender.texts[1]?.contextToken, "ctx-2");

			// Chained turn + /new command
			await runtime.admitUpdates({
				cursor: "c1",
				nextCursor: "c2",
				messages: [
					makeMessage({ messageId: "m4", fromUserId: "alice@im.wechat", text: "继续聊", contextToken: "ctx-3", createdAt: 300 }),
					makeMessage({ messageId: "m5", fromUserId: "alice@im.wechat", text: "/new", contextToken: "ctx-4", createdAt: 400 }),
				],
			});
			await waitUntil(() => sender.texts.length === 4);
			assert.equal(sender.texts[2]?.text, "第二轮回复");
			assert.equal(sender.texts[3]?.text, "好的，已开始新的对话。");
		} finally {
			await runtime.shutdown();
		}

		// Reopen on the same SQLite file: credentials, cursor, and peer conversation survive!
		runtime = await createHost();
		try {
			const state = await runtime.relayState();
			assert.equal(state.status, "active");
			assert.equal(state.cursor, "c2");
			assert.equal(state.credentials?.botToken, "tok-1");

			await runtime.admitUpdates({
				cursor: "c2",
				nextCursor: "c3",
				messages: [
					makeMessage({ messageId: "m6", fromUserId: "alice@im.wechat", text: "重启后", contextToken: "ctx-5", createdAt: 500 }),
				],
			});
			await waitUntil(() => sender.texts.length === 5);
			assert.equal(sender.texts[4]?.text, "重置后的回复");

			const turns = await runtime.listTurns(10);
			assert.equal(turns.length, 5);
			assert(turns.every((t) => t.status === "delivered"));
		} finally {
			await runtime.shutdown();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("chunked delivery checkpoints sent chunks and retries only unsent chunks", async () => {
	const storage = new MemoryStorage();
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	const longReply = `${"第一段".repeat(500)}\n\n${"第二段".repeat(500)}`;
	faux.setResponses([fauxAssistantMessage(longReply)]);
	const models = createModels();
	models.setProvider(faux.provider);

	const sender = new RecordingSender();
	sender.failOnceAtIndex = 1; // Fail second chunk once, then succeed

	const runtime = await createIlinkRuntime({
		storage,
		models,
		sender,
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 3,
		},
		logger: silentLogger(),
		retryDelayMs: () => 25,
	});

	try {
		await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages: [makeMessage({ messageId: "long-1", text: "写长一点" })],
		});
		await waitUntil(async () => {
			const turns = await runtime.listTurns(5);
			return turns[0]?.status === "delivered";
		});

		assert.equal(sender.texts.length, 2);
		assert.match(sender.texts[0]?.clientId ?? "", /-0$/);
		assert.match(sender.texts[1]?.clientId ?? "", /-1$/);
		const turns = await runtime.listTurns(5);
		assert.equal(turns[0]?.chunks, 2);
		assert.equal(turns[0]?.delivered, 2);
	} finally {
		await runtime.shutdown();
	}
});

test("HTTP router verifies signatures and admin auth before forwarding to account DO", async () => {
	const storage = new MemoryStorage();
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const runtime = await createIlinkRuntime({
		storage,
		models,
		sender: new RecordingSender(),
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 2,
		},
		logger: silentLogger(),
	});

	const secret = "edge-secret";
	const adminToken = "admin-token";
	const dispatch = (req: Request) =>
		routeIlinkRequest(req, new URL(req.url), {
			secret,
			adminToken,
			now: () => 1_700_000_000_000,
			forward: (_account, operation, forward) =>
				handleIlinkDoRequest(ilinkDoRequest(operation, forward), runtime),
		});

	try {
		// Unsigned request rejected
		const unauth = await dispatch(new Request(`https://worker.test${ILINK_ROUTE_PREFIX}default/state`));
		assert.equal(unauth.status, 401);

		// Invalid account rejected
		const badAccount = await dispatch(
			new Request(`https://worker.test${ILINK_ROUTE_PREFIX}../state`),
		);
		assert.equal(badAccount.status, 404);

		// Admin turns without bearer token rejected
		const unauthAdmin = await dispatch(
			new Request(`https://worker.test${ILINK_ROUTE_PREFIX}default/turns`),
		);
		assert.equal(unauthAdmin.status, 401);

		// Admin turns with valid bearer token succeeds
		const okAdmin = await dispatch(
			new Request(`https://worker.test${ILINK_ROUTE_PREFIX}default/turns`, {
				headers: { authorization: `Bearer ${adminToken}` },
			}),
		);
		assert.equal(okAdmin.status, 200);
		const body = (await okAdmin.json()) as { account: { status: string }; turns: unknown[] };
		assert.equal(body.account.status, "unconfigured");
		assert.deepEqual(body.turns, []);
	} finally {
		await runtime.shutdown();
	}
});

test("end-to-end: QR login -> relay poll -> durable host -> model -> relay send -> session expiry", async () => {
	const secret = "shared-e2e-secret";
	let qrPolls = 0;
	let qrCount = 0;
	let updatesServed = 0;
	let expireNextPoll = false;
	const sentToWechat: Array<{ to_user_id: string; context_token: string; text: string; client_id: string }> = [];
	const typingEvents: Array<{ userId: string; status: number }> = [];

	// 1. Mock WeChat iLink backend
	const mockIlink = await startNodeServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const rawBody = await readNodeBody(req);
		const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

		if (url.pathname === "/ilink/bot/get_bot_qrcode") {
			qrCount += 1;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					ret: 0,
					qrcode: `qr-${qrCount}`,
					qrcode_img_content: `https://weixin.qq.com/x/qr-${qrCount}`,
				}),
			);
			return;
		}
		if (url.pathname === "/ilink/bot/get_qrcode_status") {
			qrPolls += 1;
			res.writeHead(200, { "content-type": "application/json" });
			if (qrPolls === 1) {
				res.end(JSON.stringify({ status: "expired" }));
			} else if (qrPolls === 2) {
				res.end(JSON.stringify({ status: "scaned" }));
			} else {
				res.end(
					JSON.stringify({
						status: "confirmed",
						bot_token: "live-bot-token",
						ilink_bot_id: "bot-e2e@im.bot",
						ilink_user_id: "owner@im.wechat",
						baseurl: mockIlink.url,
					}),
				);
			}
			return;
		}
		if (url.pathname === "/ilink/bot/getupdates") {
			if (expireNextPoll) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ errcode: ILINK_SESSION_EXPIRED_CODE, errmsg: "expired" }));
				return;
			}
			updatesServed += 1;
			res.writeHead(200, { "content-type": "application/json" });
			if (updatesServed === 1) {
				res.end(
					JSON.stringify({
						ret: 0,
						get_updates_buf: "buf-1",
						msgs: [
							{
								message_id: 777,
								from_user_id: "owner@im.wechat",
								context_token: "ctx-e2e",
								create_time_ms: Date.now(),
								message_type: IlinkMessageType.user,
								item_list: [{ type: IlinkItemType.text, text_item: { text: "帮我总结一下" } }],
							},
						],
					}),
				);
			} else {
				// Simulate a brief long-poll wait before returning empty
				await new Promise((resolve) => setTimeout(resolve, 40));
				res.end(JSON.stringify({ ret: 0, get_updates_buf: "buf-1", msgs: [] }));
			}
			return;
		}
		if (url.pathname === "/ilink/bot/getconfig") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0, typing_ticket: "tt-e2e" }));
			return;
		}
		if (url.pathname === "/ilink/bot/sendtyping") {
			typingEvents.push({
				userId: String(body.ilink_user_id),
				status: Number(body.status),
			});
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0 }));
			return;
		}
		if (url.pathname === "/ilink/bot/sendmessage") {
			const msg = body.msg as {
				to_user_id: string;
				context_token: string;
				client_id: string;
				item_list: Array<{ text_item: { text: string } }>;
			};
			sentToWechat.push({
				to_user_id: msg.to_user_id,
				context_token: msg.context_token,
				client_id: msg.client_id,
				text: msg.item_list[0]?.text_item.text ?? "",
			});
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0, message_id: `sent-${sentToWechat.length}` }));
			return;
		}
		if (url.pathname === "/ilink/bot/msg/notifystart" || url.pathname === "/ilink/bot/msg/notifystop") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0 }));
			return;
		}
		res.writeHead(404);
		res.end();
	});

	// 2. Mock Cloudflare Worker + Durable Object hosting createIlinkRuntime
	let runtime: IlinkRuntime | null = null;
	const mockWorker = await startNodeServer(async (req, res) => {
		const url = new URL(req.url ?? "/", mockWorker.url);
		const body = await readNodeBody(req);
		const webRequest = new Request(url, {
			method: req.method ?? "GET",
			headers: Object.entries(req.headers).flatMap(([k, v]) =>
				v === undefined ? [] : Array.isArray(v) ? v.map((item) => [k, item] as [string, string]) : [[k, v] as [string, string]],
			),
			...(req.method === "GET" || req.method === "HEAD" ? {} : { body }),
		});
		const response = await routeIlinkRequest(webRequest, url, {
			secret,
			adminToken: "e2e-admin",
			now: () => Date.now(),
			forward: (_account, operation, forward) => {
				assert(runtime);
				return handleIlinkDoRequest(ilinkDoRequest(operation, forward), runtime);
			},
		});
		const text = await response.text();
		res.writeHead(response.status, { "content-type": "application/json" });
		res.end(text);
	});

	const workerClient = new IlinkWorkerClient({
		workerUrl: mockWorker.url,
		secret,
		account: "default",
	});

	// 3. Start Relay first (so we know its URL for RelaySender)
	const relay = await startRelay({
		port: 0,
		host: "127.0.0.1",
		secret,
		worker: workerClient,
		logger: silentLogger(),
		idleRefreshMs: 50,
		stateRefreshMs: 200,
		maxBackoffMs: 100,
	});

	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("**这是总结**：一切正常。")]);
	const models = createModels();
	models.setProvider(faux.provider);

	runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender: new RelaySender({
			relayUrl: `http://127.0.0.1:${relay.port}`,
			secret,
		}),
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: null,
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 3,
		},
		logger: silentLogger(),
		retryDelayMs: () => 20,
	});

	try {
		// 4. Perform QR login (1 expired -> 1 scanned -> confirmed)
		const events: string[] = [];
		const loginResult = await runIlinkLogin({
			client: new IlinkClient({ baseUrl: mockIlink.url }),
			worker: workerClient,
			pollDelayMs: 5,
			onQrCode: (qr, attempt) => events.push(`qr:${attempt}:${qr.qrcode}`),
			onScanned: () => events.push("scanned"),
			onExpired: (attempt) => events.push(`expired:${attempt}`),
		});
		assert.equal(loginResult.attempts, 2);
		assert.deepEqual(events, ["qr:1:qr-1", "expired:1", "qr:2:qr-2", "scanned"]);

		// 5. Relay picks up stored credentials, polls message, DO answers and replies through Relay
		await waitUntil(
			() =>
				sentToWechat.length === 1 &&
				typingEvents.some((event) => event.userId === "owner@im.wechat" && event.status === 2),
		);
		assert.equal(sentToWechat[0]?.to_user_id, "owner@im.wechat");
		assert.equal(sentToWechat[0]?.context_token, "ctx-e2e");
		assert.equal(sentToWechat[0]?.text, "这是总结：一切正常。");
		assert(typingEvents.some((event) => event.userId === "owner@im.wechat" && event.status === 1));
		assert(typingEvents.some((event) => event.userId === "owner@im.wechat" && event.status === 2));

		// 6. Trigger session expiry (-14) and verify Relay reports expired to DO
		expireNextPoll = true;
		await waitUntil(async () => (await runtime!.account()).status === "expired");
		assert.equal(relay.status().status, "expired");
	} finally {
		await relay.close();
		await runtime.shutdown();
		await mockWorker.close();
		await mockIlink.close();
	}
});

test("AES-128-ECB media crypto and signed R2 edge media routes work end-to-end", async () => {
	const rawKey = Buffer.from("00112233445566778899aabbccddeeff", "hex");
	assert.deepEqual(parseIlinkAesKey("00112233445566778899aabbccddeeff"), rawKey);
	assert.deepEqual(parseIlinkAesKey(rawKey.toString("base64")), rawKey);
	assert.deepEqual(parseIlinkAesKey(Buffer.from("00112233445566778899aabbccddeeff", "ascii").toString("base64")), rawKey);
	assert.equal(parseIlinkAesKey("not-a-key"), null);

	const plaintext = Buffer.from("hello encrypted wechat image bytes");
	const ciphertext = encryptIlinkMedia(plaintext, rawKey);
	assert.deepEqual(decryptIlinkMedia(ciphertext, rawKey), plaintext);
	assert.deepEqual(
		detectMediaFormat(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d]), "image", null),
		{ contentType: "image/png", ext: "png" },
	);
	assert.deepEqual(
		detectMediaFormat(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), "image", null),
		{ contentType: "image/jpeg", ext: "jpg" },
	);
	assert.match(randomMediaKey(0, "png"), /^[0-9a-f]{32}-0\.png$/);

	const objects = new Map<string, { body: ArrayBuffer; contentType: string }>();
	const mediaStore: IlinkMediaStore = {
		async put(key, data, contentType) {
			objects.set(key, { body: data.slice(0), contentType });
		},
		async get(key) {
			return objects.get(key) ?? null;
		},
	};

	const secret = "media-secret";
	const now = 1_700_000_000_000;
	const putPath = `${ILINK_ROUTE_PREFIX}default/media/img-1.image`;
	const putHeaders = await signedIlinkHeaders(secret, { method: "PUT", path: putPath, body: plaintext }, now);
	const putResponse = await routeIlinkRequest(
		new Request(`https://worker.test${putPath}`, {
			method: "PUT",
			headers: { "content-type": "image/jpeg", ...putHeaders },
			body: Uint8Array.from(plaintext),
		}),
		new URL(`https://worker.test${putPath}`),
		{
			secret,
			adminToken: undefined,
			now: () => now,
			media: mediaStore,
			forward: async () => new Response("unexpected", { status: 500 }),
		},
	);
	assert.equal(putResponse.status, 200);
	const putJson = (await putResponse.json()) as { key: string; size: number };
	assert.equal(putJson.key, "default/img-1.image");
	assert.equal(putJson.size, plaintext.byteLength);

	const getHeaders = await signedIlinkHeaders(secret, { method: "GET", path: putPath, body: "" }, now);
	const getResponse = await routeIlinkRequest(
		new Request(`https://worker.test${putPath}`, { method: "GET", headers: getHeaders }),
		new URL(`https://worker.test${putPath}`),
		{
			secret,
			adminToken: undefined,
			now: () => now,
			media: mediaStore,
			forward: async () => new Response("unexpected", { status: 500 }),
		},
	);
	assert.equal(getResponse.status, 200);
	assert.equal(getResponse.headers.get("content-type"), "image/jpeg");
	assert.deepEqual(Buffer.from(await getResponse.arrayBuffer()), plaintext);
});

test("WeChat chat dispatches GitHub jobs directly through the shared RepoDurableObject bridge", async () => {
	const dispatches: DispatchPlanInput[] = [];
	const bridge: IlinkGitHubBridge = {
		actor: "somarlyonks",
		async listJobs(repo, limit) {
			return { repo, limit, jobs: [{ id: "1", status: "succeeded" }] };
		},
		async dispatch(input) {
			dispatches.push(input);
			return { status: 202, body: { ok: true, jobId: "42" } };
		},
	};

	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("github_dispatch_work", {
				repo: "somarlyonks/pig",
				instructions: "Add healthz test",
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("已派发任务 #42 到 somarlyonks/pig。"),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const sender = new RecordingSender();

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender,
		githubBridge: bridge,
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 2,
		},
		logger: silentLogger(),
	});

	try {
		await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages: [makeMessage({ messageId: "gh-1", text: "帮我在 somarlyonks/pig 加个 healthz 测试" })],
		});
		await waitUntil(() => sender.texts.length === 1);
		assert.equal(dispatches.length, 1);
		assert.equal(dispatches[0]?.actor, "somarlyonks");
		assert.equal(dispatches[0]?.capability, "pig.work");
		assert.equal(dispatches[0]?.params.repo, "somarlyonks/pig");
		assert.match(dispatches[0]?.dispatchKey ?? "", /^ilink:\d+:/);
		assert.equal(sender.texts[0]?.text, "已派发任务 #42 到 somarlyonks/pig。");
	} finally {
		await runtime.shutdown();
	}
});

test("github_cancel_jobs rejects malformed anchor inputs instead of widening to repo-wide cancel", async () => {
	const dispatches: Array<Record<string, unknown>> = [];
	const ext = createIlinkGitHubTools({
		actor: "somarlyonks",
		listJobs: async () => [],
		dispatch: async (input) => {
			dispatches.push(input.params);
			return { status: 202, body: { ok: true, jobId: "1" } };
		},
	});
	const cancelTool = ext.tools?.find((t) => t.name === "github_cancel_jobs");
	assert.ok(cancelTool);
	const api = { taskId: 7, callId: "call-1", now: () => 1000 } as never;

	for (const bad of [
		{ repo: "acme/app", anchor: "42", anchorType: "issue" },
		{ repo: "acme/app", anchor: 42.5, anchorType: "pull_request" },
		{ repo: "acme/app", anchor: 0, anchorType: "issue" },
		{ repo: "acme/app", anchor: 42 },
		{ repo: "acme/app", anchorType: "pull_request" },
		{ repo: "acme/app", anchor: 42, anchorType: "commit" },
	]) {
		const res = await cancelTool.execute(bad, api, BACKGROUND_CONTEXT);
		assert.equal(
			(res as { isError?: boolean }).isError,
			true,
			`expected error for malformed cancel input: ${JSON.stringify(bad)}`,
		);
	}
	assert.equal(dispatches.length, 0, "malformed cancel inputs must never dispatch");

	const scoped = await cancelTool.execute(
		{ repo: "acme/app", anchor: 42, anchorType: "pull_request" },
		api,
		BACKGROUND_CONTEXT,
	);
	assert.equal((scoped as { isError?: boolean }).isError, undefined);
	assert.deepEqual(dispatches[0], { repo: "acme/app", anchor: 42, anchorType: "pull_request" });

	const repoWide = await cancelTool.execute({ repo: "acme/app" }, api, BACKGROUND_CONTEXT);
	assert.equal((repoWide as { isError?: boolean }).isError, undefined);
	assert.deepEqual(dispatches[1], { repo: "acme/app" });
});

test("zero-port outbound relay polls outbox and bridges decrypted inbound media to R2", async () => {
	const secret = "outbound-e2e-secret";
	const aesKeyHex = "0123456789abcdef0123456789abcdef";
	const imagePlaintext = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("fake-png-payload")]);
	const imageCiphertext = encryptIlinkMedia(imagePlaintext, Buffer.from(aesKeyHex, "hex"));
	const r2Objects = new Map<string, { body: ArrayBuffer; contentType: string }>();
	const sentToWechat: Array<{ to_user_id: string; context_token: string; text: string }> = [];
	let updatesServed = 0;

	const mediaStore: IlinkMediaStore = {
		async put(key, data, contentType) {
			r2Objects.set(key, { body: data.slice(0), contentType });
		},
		async get(key) {
			return r2Objects.get(key) ?? null;
		},
	};

	const mockIlinkAndCdn = await startNodeServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const rawBody = await readNodeBody(req);
		const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

		if (url.pathname === "/download") {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(imageCiphertext);
			return;
		}
		if (url.pathname === "/ilink/bot/getupdates") {
			updatesServed += 1;
			res.writeHead(200, { "content-type": "application/json" });
			if (updatesServed === 1) {
				res.end(
					JSON.stringify({
						ret: 0,
						get_updates_buf: "ob-1",
						msgs: [
							{
								message_id: 888,
								from_user_id: "owner@im.wechat",
								context_token: "ctx-outbound",
								create_time_ms: Date.now(),
								message_type: IlinkMessageType.user,
								item_list: [
									{
										type: IlinkItemType.image,
										image_item: {
											aeskey: aesKeyHex,
											media: { encrypt_query_param: "enc-img-888" },
										},
									},
								],
							},
						],
					}),
				);
			} else {
				await new Promise((resolve) => setTimeout(resolve, 40));
				res.end(JSON.stringify({ ret: 0, get_updates_buf: "ob-1", msgs: [] }));
			}
			return;
		}
		if (url.pathname === "/ilink/bot/getconfig") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0, typing_ticket: "tt-ob" }));
			return;
		}
		if (url.pathname === "/ilink/bot/sendtyping") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0 }));
			return;
		}
		if (url.pathname === "/ilink/bot/sendmessage") {
			const msg = body.msg as {
				to_user_id: string;
				context_token: string;
				item_list: Array<{ text_item: { text: string } }>;
			};
			sentToWechat.push({
				to_user_id: msg.to_user_id,
				context_token: msg.context_token,
				text: msg.item_list[0]?.text_item.text ?? "",
			});
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0, message_id: `outbox-sent-${sentToWechat.length}` }));
			return;
		}
		if (url.pathname === "/ilink/bot/msg/notifystart" || url.pathname === "/ilink/bot/msg/notifystop") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0 }));
			return;
		}
		res.writeHead(404);
		res.end();
	});

	const outbox = new OutboxBridge({ textTimeoutMs: 5_000, typingTimeoutMs: 2_000 });
	const faux = fauxProvider({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
	let receivedUserContent: unknown = null;
	faux.setResponses([
		(context) => {
			const last = context.messages[context.messages.length - 1];
			receivedUserContent = last?.content ?? null;
			return fauxAssistantMessage("收到你的图片附件了！");
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender: new OutboundRelaySender(outbox),
		outbox,
		media: mediaStore,
		mediaEnabled: true,
		config: {
			modelSpec: "faux/faux-vision",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: null,
			mediaPublicUrl: "https://pig.r2.somarl.com",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 3,
		},
		logger: silentLogger(),
		retryDelayMs: () => 20,
	});

	await runtime.setCredentials({
		botToken: "tok-outbound",
		baseUrl: mockIlinkAndCdn.url,
		botId: "bot-ob@im.bot",
		ownerUserId: "owner@im.wechat",
	});

	const mockWorker = await startNodeServer(async (req, res) => {
		const url = new URL(req.url ?? "/", mockWorker.url);
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		const rawBody = Buffer.concat(chunks);
		const webRequest = new Request(url, {
			method: req.method ?? "GET",
			headers: Object.entries(req.headers).flatMap(([k, v]) =>
				v === undefined ? [] : Array.isArray(v) ? v.map((item) => [k, item] as [string, string]) : [[k, v] as [string, string]],
			),
			...(req.method === "GET" || req.method === "HEAD" ? {} : { body: rawBody }),
		});
		const response = await routeIlinkRequest(webRequest, url, {
			secret,
			adminToken: undefined,
			now: () => Date.now(),
			media: mediaStore,
			forward: (_account, operation, forward) =>
				handleIlinkDoRequest(ilinkDoRequest(operation, forward), runtime),
		});
		const buf = Buffer.from(await response.arrayBuffer());
		res.writeHead(response.status, {
			"content-type": response.headers.get("content-type") ?? "application/json",
		});
		res.end(buf);
	});

	const relay = await startRelay({
		port: null, // Zero listening ports!
		secret,
		worker: new IlinkWorkerClient({ workerUrl: mockWorker.url, secret, account: "default" }),
		cdnBaseUrl: mockIlinkAndCdn.url,
		logger: silentLogger(),
		idleRefreshMs: 40,
		stateRefreshMs: 200,
		outboxWaitMs: 300,
		maxBackoffMs: 100,
	});

	try {
		assert.equal(relay.port, null);
		await waitUntil(() => sentToWechat.length === 1);
		assert.equal(sentToWechat[0]?.to_user_id, "owner@im.wechat");
		assert.equal(sentToWechat[0]?.context_token, "ctx-outbound");
		assert.equal(sentToWechat[0]?.text, "收到你的图片附件了！");

		// Decrypted PNG bytes landed under an unguessable 128-bit key in R2
		const keys = [...r2Objects.keys()];
		assert.equal(keys.length, 1);
		const storedKey = keys[0]!;
		assert.match(storedKey, /^default\/[0-9a-f]{32}-0\.png$/);
		const stored = r2Objects.get(storedKey);
		assert(stored);
		assert.equal(stored.contentType, "image/png");
		assert.deepEqual(Buffer.from(stored.body), imagePlaintext);

		// Vision-capable model received BOTH the public R2 URL in text AND inline ImageContent
		assert(Array.isArray(receivedUserContent));
		const parts = receivedUserContent as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
		assert.match(parts[0]?.text ?? "", new RegExp(`https://pig\\.r2\\.somarl\\.com/${storedKey}`));
		assert.equal(parts[1]?.type, "image");
		assert.equal(parts[1]?.mimeType, "image/png");
		assert.deepEqual(Buffer.from(parts[1]?.data ?? "", "base64"), imagePlaintext);

		await waitUntil(() => relay.status().outboxDelivered >= 1);
		assert.equal(relay.status().transport, "outbound");
		assert.equal(relay.status().outboxDelivered, 1);
	} finally {
		await relay.close();
		await runtime.shutdown();
		await mockWorker.close();
		await mockIlinkAndCdn.close();
	}
});

test("WeChat chat uses DeepSeek web_search and web_fetch tools", async () => {
	const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
	const mockFetch: typeof fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input.toString();
		const headers = new Headers(init?.headers);
		const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		calls.push({ url, auth: headers.get("authorization"), body });
		if (url.endsWith("/v1/tools/search")) {
			return Response.json({
				results: [
					{
						title: "DeepSeek Docs",
						url: "https://api-docs.deepseek.com/",
						summary: "Official API documentation for DeepSeek.",
					},
				],
			});
		}
		if (url.endsWith("/v1/tools/fetch")) {
			return Response.json({
				title: "DeepSeek API Docs",
				content: "# Overview\nSearch and fetch tools return Markdown.",
			});
		}
		return new Response("not found", { status: 404 });
	};

	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	const seenToolResults: string[] = [];
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("web_search", {
				query: "DeepSeek tools search",
				count: 3,
				ori_question: "DeepSeek 搜索接口文档",
			}),
			{ stopReason: "toolUse" },
		),
		(context) => {
			const last = context.messages[context.messages.length - 1];
			if (last?.role === "toolResult") {
				seenToolResults.push(
					last.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
				);
			}
			return fauxAssistantMessage(
				fauxToolCall("web_fetch", { url: "https://api-docs.deepseek.com/" }),
				{ stopReason: "toolUse" },
			);
		},
		(context) => {
			const last = context.messages[context.messages.length - 1];
			if (last?.role === "toolResult") {
				seenToolResults.push(
					last.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
				);
			}
			return fauxAssistantMessage("查到了：DeepSeek 官方接口返回 Markdown 正文。");
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const sender = new RecordingSender();

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender,
		extensions: [createIlinkWebTools({ apiKey: "sk-deepseek-test", fetch: mockFetch })],
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 2,
		},
		logger: silentLogger(),
	});

	try {
		await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages: [makeMessage({ messageId: "web-1", text: "帮我查下 DeepSeek 搜索接口文档" })],
		});
		await waitUntil(() => sender.texts.length === 1);

		assert.equal(calls.length, 2);
		assert.equal(calls[0]?.url, "https://api.deepseek.com/v1/tools/search");
		assert.equal(calls[0]?.auth, "Bearer sk-deepseek-test");
		assert.equal(calls[0]?.body.query, "DeepSeek tools search");
		assert.equal(calls[0]?.body.count, 3);
		assert.equal(calls[1]?.url, "https://api.deepseek.com/v1/tools/fetch");
		assert.equal(calls[1]?.body.url, "https://api-docs.deepseek.com/");
		assert.match(seenToolResults[0] ?? "", /DeepSeek Docs/);
		assert.match(seenToolResults[1] ?? "", /Search and fetch tools return Markdown/);
		assert.equal(sender.texts[0]?.text, "查到了：DeepSeek 官方接口返回 Markdown 正文。");
	} finally {
		await runtime.shutdown();
	}
});

test("idle outbound relay sends zero outbox/state/cursor DO calls and wakes on demand", async () => {
	const secret = "idle-hibernation-secret";
	const operations: string[] = [];
	const sentToWechat: string[] = [];
	let releaseMessage = false;
	let emptyPolls = 0;

	const mockIlink = await startNodeServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const rawBody = await readNodeBody(req);
		const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

		if (url.pathname === "/ilink/bot/getupdates") {
			res.writeHead(200, { "content-type": "application/json" });
			if (releaseMessage) {
				releaseMessage = false;
				res.end(
					JSON.stringify({
						ret: 0,
						get_updates_buf: "cursor-after-msg",
						msgs: [
							{
								message_id: 999,
								from_user_id: "owner@im.wechat",
								context_token: "ctx-idle",
								create_time_ms: Date.now(),
								message_type: IlinkMessageType.user,
								item_list: [{ type: IlinkItemType.text, text_item: { text: "醒了吗" } }],
							},
						],
					}),
				);
				return;
			}
			emptyPolls += 1;
			await new Promise((resolve) => setTimeout(resolve, 25));
			// Even if iLink rotates get_updates_buf on every empty poll, the DO must stay asleep.
			res.end(
				JSON.stringify({
					ret: 0,
					get_updates_buf: `empty-cursor-${emptyPolls}`,
					msgs: [],
				}),
			);
			return;
		}
		if (url.pathname === "/ilink/bot/getconfig") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0, typing_ticket: "tt-idle" }));
			return;
		}
		if (url.pathname === "/ilink/bot/sendtyping") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0 }));
			return;
		}
		if (url.pathname === "/ilink/bot/sendmessage") {
			const msg = body.msg as { item_list: Array<{ text_item: { text: string } }> };
			sentToWechat.push(msg.item_list[0]?.text_item.text ?? "");
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0, message_id: `wake-sent-${sentToWechat.length}` }));
			return;
		}
		if (url.pathname === "/ilink/bot/msg/notifystart" || url.pathname === "/ilink/bot/msg/notifystop") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ret: 0 }));
			return;
		}
		res.writeHead(404);
		res.end();
	});

	const outbox = new OutboxBridge({ textTimeoutMs: 5_000, typingTimeoutMs: 2_000 });
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("醒了，随时待命。")]);
	const models = createModels();
	models.setProvider(faux.provider);

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender: new OutboundRelaySender(outbox),
		outbox,
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: null,
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 3,
		},
		logger: silentLogger(),
		retryDelayMs: () => 20,
	});

	await runtime.setCredentials({
		botToken: "tok-idle",
		baseUrl: mockIlink.url,
		botId: "bot-idle@im.bot",
		ownerUserId: "owner@im.wechat",
	});

	const mockWorker = await startNodeServer(async (req, res) => {
		const url = new URL(req.url ?? "/", mockWorker.url);
		const rawBody = await readNodeBody(req);
		const webRequest = new Request(url, {
			method: req.method ?? "GET",
			headers: Object.entries(req.headers).flatMap(([k, v]) =>
				v === undefined ? [] : Array.isArray(v) ? v.map((item) => [k, item] as [string, string]) : [[k, v] as [string, string]],
			),
			...(req.method === "GET" || req.method === "HEAD" ? {} : { body: rawBody }),
		});
		const response = await routeIlinkRequest(webRequest, url, {
			secret,
			adminToken: undefined,
			now: () => Date.now(),
			forward: (_account, operation, forward) => {
				operations.push(operation);
				return handleIlinkDoRequest(ilinkDoRequest(operation, forward), runtime);
			},
		});
		const text = await response.text();
		res.writeHead(response.status, { "content-type": "application/json" });
		res.end(text);
	});

	const relay = await startRelay({
		port: null,
		secret,
		worker: new IlinkWorkerClient({ workerUrl: mockWorker.url, secret, account: "default" }),
		logger: silentLogger(),
		minEmptyPollMs: 0,
		outboxWaitMs: 2_000,
	});

	try {
		// Let several empty getupdates polls with rotating cursors complete while idle.
		await waitUntil(() => emptyPolls >= 4);
		assert.deepEqual(operations, ["state"]);

		// Now deliver a real message: outbox polling wakes on demand and commits the cursor cleanly.
		releaseMessage = true;
		await waitUntil(() => sentToWechat.length === 1);
		assert.equal(sentToWechat[0], "醒了，随时待命。");
		await waitUntil(async () => (await runtime.activeTurns()) === 0);
		assert.equal((await runtime.relayState()).cursor, "cursor-after-msg");

		// Wait briefly for the final outbox/poll to observe activeTurns=0, then verify silence.
		await new Promise((resolve) => setTimeout(resolve, 120));
		const opsAfterIdle = operations.length;
		const emptyBefore = emptyPolls;
		await waitUntil(() => emptyPolls >= emptyBefore + 4);
		assert.equal(operations.length, opsAfterIdle);
	} finally {
		await relay.close();
		await runtime.shutdown();
		await mockWorker.close();
		await mockIlink.close();
	}
});

test("outbox/poll returns immediately when idle or when all turns are sleeping in retry backoff", async () => {
	const outbox = new OutboxBridge({ textTimeoutMs: 5_000, typingTimeoutMs: 2_000 });
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("稍后重试这条回复")]);
	const models = createModels();
	models.setProvider(faux.provider);

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender: new OutboundRelaySender(outbox),
		outbox,
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 3,
		},
		logger: silentLogger(),
		retryDelayMs: () => 15_000,
	});

	try {
		// 1. Idle poll returns immediately instead of holding the DO open for waitMs.
		const idleStart = Date.now();
		const idleRes = await handleIlinkDoRequest(
			ilinkDoRequest("outbox/poll", { method: "POST", body: JSON.stringify({ waitMs: 10_000 }) }),
			runtime,
		);
		assert.equal(idleRes.status, 200);
		assert.ok(Date.now() - idleStart < 1_000);
		const idleBody = (await idleRes.json()) as {
			item: unknown;
			activeTurns: number;
			nextWakeAt: number | null;
		};
		assert.equal(idleBody.item, null);
		assert.equal(idleBody.activeTurns, 0);
		assert.equal(idleBody.nextWakeAt, null);

		// 2. Admit a message, fail delivery once so the turn enters sleeping backoff.
		await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages: [makeMessage({ messageId: "sleep-1", text: "你好" })],
		});

		// Drain typing (if queued) and then fail the text item so deliverPhase sleeps for 15s.
		let failedText = false;
		while (!failedText) {
			const res = await handleIlinkDoRequest(
				ilinkDoRequest("outbox/poll", { method: "POST", body: JSON.stringify({ waitMs: 3_000 }) }),
				runtime,
			);
			const poll = (await res.json()) as {
				item: { id: string; kind: "text" | "typing" } | null;
			};
			assert(poll.item);
			const error = poll.item.kind === "text" ? "transient relay error" : null;
			if (poll.item.kind === "text") failedText = true;
			await handleIlinkDoRequest(
				ilinkDoRequest("outbox/ack", {
					method: "POST",
					body: JSON.stringify({ id: poll.item.id, error, retryable: true }),
				}),
				runtime,
			);
		}

		// Poll again: must return immediately with nextWakeAt rather than holding for 10s.
		const sleepStart = Date.now();
		const sleepRes = await handleIlinkDoRequest(
			ilinkDoRequest("outbox/poll", { method: "POST", body: JSON.stringify({ waitMs: 10_000 }) }),
			runtime,
		);
		assert.equal(sleepRes.status, 200);
		assert.ok(Date.now() - sleepStart < 1_000);
		const sleepBody = (await sleepRes.json()) as {
			item: unknown;
			activeTurns: number;
			nextWakeAt: number | null;
		};
		assert.equal(sleepBody.item, null);
		assert.equal(sleepBody.activeTurns, 1);
		assert.equal(typeof sleepBody.nextWakeAt, "number");
		assert.ok((sleepBody.nextWakeAt ?? 0) > Date.now());
	} finally {
		await runtime.shutdown();
	}
});

test("parseIlinkJson preserves uint64 message_id, msg_id, and svr_id precision", () => {
	const raw =
		'{"ret":0,"msgs":[{"message_id":7532662779407740041,"item_list":[{"msg_id":7532662779407740042,"ref_msg":{"svr_id":7532662779407740043}}]}]}';
	const parsed = parseIlinkJson(raw) as {
		msgs: Array<{
			message_id: string;
			item_list: Array<{ msg_id: string; ref_msg: { svr_id: string } }>;
		}>;
	};
	assert.equal(parsed.msgs[0]?.message_id, "7532662779407740041");
	assert.equal(parsed.msgs[0]?.item_list[0]?.msg_id, "7532662779407740042");
	assert.equal(parsed.msgs[0]?.item_list[0]?.ref_msg.svr_id, "7532662779407740043");
});

test("IlinkClient retries rejected context_token, detects silent drops, and sends v3 headers", async () => {
	const attempts: Array<{ headers: Headers; body: Record<string, unknown>; url: string }> = [];
	let scenario: "fallback-tokenless" | "fallback-fresher" | "silent-drop" | "account-expired" =
		"fallback-tokenless";

	const mockFetch: typeof fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input.toString();
		const headers = new Headers(init?.headers);
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
		attempts.push({ headers, body, url });
		if (url.includes("/ilink/bot/msg/notify")) {
			return Response.json({ ret: 0 });
		}
		const msg = body.msg as { context_token?: string } | undefined;
		if (scenario === "fallback-tokenless") {
			if (msg?.context_token) {
				return Response.json({ errcode: ILINK_SESSION_EXPIRED_CODE, errmsg: "stale context" });
			}
			return new Response('{"ret":0,"message_id":7532662779407740099}', {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		if (scenario === "fallback-fresher") {
			if (msg?.context_token === "old-ctx") {
				return Response.json({ ret: ILINK_NOT_TAKEN_CODE, errmsg: "rejected" });
			}
			if (msg?.context_token === "new-ctx") {
				return Response.json({ ret: 0, message_id: "999" });
			}
			return Response.json({ ret: ILINK_NOT_TAKEN_CODE });
		}
		if (scenario === "silent-drop") {
			return Response.json({ ret: 0 });
		}
		return Response.json({ errcode: ILINK_SESSION_EXPIRED_CODE, errmsg: "bot logged out" });
	};

	const client = IlinkClient.withCredentials(
		{ botToken: "tok-v3", baseUrl: ILINK_DEFAULT_BASE_URL },
		{ fetch: mockFetch },
	);

	await client.notifyStart();
	assert.equal(attempts[0]?.headers.get("ilink-app-id"), "bot");
	assert.equal(attempts[0]?.headers.get("ilink-app-clientversion"), ILINK_CLIENT_VERSION);
	assert.equal(
		((attempts[0]?.body.base_info as Record<string, unknown>)?.bot_agent as string | undefined)?.startsWith(
			"PiG/",
		),
		true,
	);

	const sent1 = await client.sendText({
		toUserId: "alice@im.wechat",
		contextToken: "stale-ctx",
		text: "hello",
		clientId: "c-1",
	});
	assert.equal(sent1.messageId, "7532662779407740099");

	scenario = "fallback-fresher";
	const sent2 = await client.sendText({
		toUserId: "alice@im.wechat",
		contextToken: "old-ctx",
		text: "hello again",
		clientId: "c-2",
		latestContextToken: () => "new-ctx",
	});
	assert.equal(sent2.messageId, "999");

	scenario = "silent-drop";
	await assert.rejects(
		() =>
			client.sendText({
				toUserId: "alice@im.wechat",
				contextToken: "ctx",
				text: "dropped?",
				clientId: "c-3",
			}),
		/without a message_id/,
	);

	scenario = "account-expired";
	await assert.rejects(
		() =>
			client.sendText({
				toUserId: "alice@im.wechat",
				contextToken: "ctx",
				text: "expired?",
				clientId: "c-4",
			}),
		(error: unknown) => error instanceof IlinkApiError && error.sessionExpired,
	);

	await client.notifyStop();
});

test("splitForWechat respects UTF-8 byte limits and media download blocks untrusted CDN redirects", async () => {
	const emojis = "🎉".repeat(60); // 60 chars = 240 UTF-8 bytes
	const chunks = splitForWechat(emojis, 1_000, 8, 100);
	assert.equal(chunks.length, 3);
	for (const chunk of chunks) {
		assert.ok(new TextEncoder().encode(chunk).byteLength <= 100);
	}

	assert.equal(isTrustedIlinkMediaUrl("https://novac2c.cdn.weixin.qq.com/c2c/download?x=1"), true);
	assert.equal(isTrustedIlinkMediaUrl("https://mmbiz.qpic.cn/sz_mmbiz_jpg/abc"), true);
	assert.equal(isTrustedIlinkMediaUrl("http://169.254.169.254/latest/meta-data"), false);
	assert.equal(isTrustedIlinkMediaUrl("https://evil.example.com/file"), false);

	await assert.rejects(
		() =>
			downloadAndDecryptMedia(
				{
					kind: "image",
					encryptQueryParam: "abc",
					fullUrl: null,
					aesKey: null,
					fileName: null,
					contentType: "image/jpeg",
				},
				{
					fetch: async () =>
						new Response(null, {
							status: 302,
							headers: { location: "http://169.254.169.254/secret" },
						}),
				},
			),
		/Untrusted iLink CDN media URL/,
	);
});

test("coalesces consecutive normal messages per peer, combines media, and keeps commands ordered", async () => {
	const img1 = Buffer.from("fake-png-1");
	const img2 = Buffer.from("fake-png-2");
	const mediaObjects = new Map<string, { body: ArrayBuffer; contentType: string }>([
		[
			"default/img-1.png",
			{ body: img1.buffer.slice(img1.byteOffset, img1.byteOffset + img1.byteLength), contentType: "image/png" },
		],
		[
			"default/img-2.png",
			{ body: img2.buffer.slice(img2.byteOffset, img2.byteOffset + img2.byteLength), contentType: "image/png" },
		],
	]);
	const mediaStore: IlinkMediaStore = {
		async put(key, data, contentType) {
			mediaObjects.set(key, { body: data.slice(0), contentType });
		},
		async get(key) {
			return mediaObjects.get(key) ?? null;
		},
	};

	const seenInputs: unknown[] = [];
	const faux = fauxProvider({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
	faux.setResponses([
		(context) => {
			seenInputs.push(context.messages[context.messages.length - 1]?.content);
			return fauxAssistantMessage("回复-1");
		},
		(context) => {
			seenInputs.push(context.messages[context.messages.length - 1]?.content);
			return fauxAssistantMessage("回复-2");
		},
		(context) => {
			seenInputs.push(context.messages[context.messages.length - 1]?.content);
			return fauxAssistantMessage("回复-3");
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const sender = new RecordingSender();

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender,
		media: mediaStore,
		config: {
			modelSpec: "faux/faux-vision",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 2,
		},
		logger: silentLogger(),
	});

	try {
		const admitted = await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages: [
				makeMessage({ messageId: "a1", fromUserId: "alice@im.wechat", text: "第一句", createdAt: 100 }),
				makeMessage({ messageId: "b1", fromUserId: "bob@im.wechat", text: "Bob一", createdAt: 101 }),
				makeMessage({
					messageId: "a2",
					fromUserId: "alice@im.wechat",
					text: "[图片]",
					createdAt: 102,
					media: [{ key: "default/img-1.png", kind: "image", fileName: null, contentType: "image/png", size: img1.length }],
				}),
				makeMessage({
					messageId: "a3",
					fromUserId: "alice@im.wechat",
					text: "第三句",
					createdAt: 103,
					media: [{ key: "default/img-2.png", kind: "image", fileName: null, contentType: "image/png", size: img2.length }],
				}),
				makeMessage({ messageId: "b2", fromUserId: "bob@im.wechat", text: "Bob二", createdAt: 104 }),
				makeMessage({ messageId: "a4", fromUserId: "alice@im.wechat", text: "/new", createdAt: 105 }),
				makeMessage({ messageId: "a5", fromUserId: "alice@im.wechat", text: "新对话1", createdAt: 106 }),
				makeMessage({ messageId: "a6", fromUserId: "alice@im.wechat", text: "新对话2", createdAt: 107 }),
			],
		});
		assert.deepEqual(admitted, {
			admitted: 8,
			duplicates: 0,
			ignored: 0,
			cursorAccepted: true,
			cursor: "c1",
		});

		// Replaying coalesced message IDs must still deduplicate individually.
		const replay = await runtime.admitUpdates({
			cursor: "c1",
			nextCursor: "c1",
			messages: [
				makeMessage({ messageId: "a2", fromUserId: "alice@im.wechat", text: "[图片]", createdAt: 102 }),
				makeMessage({ messageId: "a3", fromUserId: "alice@im.wechat", text: "第三句", createdAt: 103 }),
			],
		});
		assert.equal(replay.admitted, 0);
		assert.equal(replay.duplicates, 2);

		await waitUntil(() => sender.texts.length === 4);
		assert.equal(seenInputs.length, 3);

		// Alice's 3 messages arrived in order: combined turn -> /new -> combined post-reset turn.
		const aliceTexts = sender.texts.filter((t) => t.peerId === "alice@im.wechat").map((t) => t.text);
		assert.equal(aliceTexts.length, 3);
		assert.equal(aliceTexts[1], "好的，已开始新的对话。");
		assert.notEqual(aliceTexts[0], aliceTexts[2]);

		// Bob received one reply for his two coalesced messages.
		const bobTexts = sender.texts.filter((t) => t.peerId === "bob@im.wechat").map((t) => t.text);
		assert.equal(bobTexts.length, 1);

		// Verify combined vision input included text from all 3 messages AND both inline images.
		const visionInput = seenInputs.find((content) => Array.isArray(content)) as
			| Array<{ type: string; text?: string; data?: string }>
			| undefined;
		assert(visionInput);
		assert.match(visionInput[0]?.text ?? "", /^第一句\n\n\[图片\]/);
		assert.match(visionInput[0]?.text ?? "", /\n\n第三句/);
		const imageParts = visionInput.filter((part) => part.type === "image");
		assert.equal(imageParts.length, 2);
		assert.deepEqual(Buffer.from(imageParts[0]?.data ?? "", "base64"), img1);
		assert.deepEqual(Buffer.from(imageParts[1]?.data ?? "", "base64"), img2);

		// Verify Bob's combined text and Alice's post-reset combined text.
		const textInputs = seenInputs.filter((content): content is string => typeof content === "string");
		assert(textInputs.includes("Bob一\n\nBob二"));
		assert(textInputs.includes("新对话1\n\n新对话2"));

		const turns = await runtime.listTurns(10);
		assert.equal(turns.length, 4);
		assert.deepEqual(
			turns.map((t) => t.messageCount).sort((a, b) => a - b),
			[1, 2, 2, 3],
		);
	} finally {
		await runtime.shutdown();
	}
});

test("coalesces messages arriving across separate batches while an earlier turn is running", async () => {
	let markFirstStarted!: () => void;
	const waitFirstStarted = new Promise<void>((resolve) => {
		markFirstStarted = resolve;
	});
	let unlockFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => {
		unlockFirst = resolve;
	});

	const prompts: string[] = [];
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([
		(context) => {
			const last = context.messages[context.messages.length - 1];
			prompts.push(typeof last?.content === "string" ? last.content : "");
			markFirstStarted();
			return fauxAssistantMessage("第一轮完成");
		},
		(context) => {
			const last = context.messages[context.messages.length - 1];
			prompts.push(typeof last?.content === "string" ? last.content : "");
			return fauxAssistantMessage("合并后的第二轮回复");
		},
		(context) => {
			const last = context.messages[context.messages.length - 1];
			prompts.push(typeof last?.content === "string" ? last.content : "");
			return fauxAssistantMessage("第三轮回复");
		},
	]);

	// Delay the first sendText so turn 1 remains active in-flight while m2..m5 arrive.
	const sender = new RecordingSender();
	const originalSendText = sender.sendText.bind(sender);
	let blockedFirst = false;
	sender.sendText = async (delivery) => {
		if (!blockedFirst) {
			blockedFirst = true;
			await firstGate;
		}
		await originalSendText(delivery);
	};

	const models = createModels();
	models.setProvider(faux.provider);

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender,
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 2,
		},
		logger: silentLogger(),
	});

	try {
		await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages: [makeMessage({ messageId: "q1", text: "先做第一个", createdAt: 100 })],
		});
		await waitFirstStarted;

		// While turn 1 is still delivering (non-terminal), admit m2, m3, /help, and m5 separately.
		await runtime.admitUpdates({
			cursor: "c1",
			nextCursor: "c2",
			messages: [makeMessage({ messageId: "q2", text: "补充 A", contextToken: "ctx-2", createdAt: 200 })],
		});
		await runtime.admitUpdates({
			cursor: "c2",
			nextCursor: "c3",
			messages: [makeMessage({ messageId: "q3", text: "补充 B", contextToken: "ctx-3", createdAt: 300 })],
		});
		await runtime.admitUpdates({
			cursor: "c3",
			nextCursor: "c4",
			messages: [makeMessage({ messageId: "q4", text: "/help", contextToken: "ctx-4", createdAt: 400 })],
		});
		await runtime.admitUpdates({
			cursor: "c4",
			nextCursor: "c5",
			messages: [makeMessage({ messageId: "q5", text: "还有 C", contextToken: "ctx-5", createdAt: 500 })],
		});

		unlockFirst();

		await waitUntil(() => sender.texts.length === 4);
		assert.deepEqual(prompts, ["先做第一个", "补充 A\n\n补充 B", "还有 C"]);
		assert.deepEqual(
			sender.texts.map((t) => t.text),
			["第一轮完成", "合并后的第二轮回复", ILINK_HELP_TEXT, "第三轮回复"],
		);
	} finally {
		unlockFirst();
		await runtime.shutdown();
	}
});

test("durable coalesceMs debounce window batches rapid idle bursts, exposes nextWakeAt, enforces caps, and recovers across reopen", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-ilink-coalesce-"));
	const dbPath = join(dir, "ilink.sqlite");
	const prompts: string[] = [];
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([
		(context) => {
			const last = context.messages[context.messages.length - 1];
			prompts.push(typeof last?.content === "string" ? last.content : "");
			return fauxAssistantMessage("防抖合并回复");
		},
		(context) => {
			const last = context.messages[context.messages.length - 1];
			prompts.push(typeof last?.content === "string" ? last.content : "");
			return fauxAssistantMessage("溢出第一批");
		},
		(context) => {
			const last = context.messages[context.messages.length - 1];
			prompts.push(typeof last?.content === "string" ? last.content : "");
			return fauxAssistantMessage("溢出第二批");
		},
		(context) => {
			const last = context.messages[context.messages.length - 1];
			prompts.push(typeof last?.content === "string" ? last.content : "");
			return fauxAssistantMessage("重启恢复回复");
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const sender = new RecordingSender();

	try {
		// 1. Outbound outbox/poll returns nextWakeAt immediately while debouncing; second message joins the same turn.
		const outbox = new OutboxBridge({ textTimeoutMs: 5_000, typingTimeoutMs: 2_000 });
		let runtime = await createIlinkRuntime({
			storage: await openNodeSqliteStorage(dbPath, { prefix: "ilink_" }),
			models,
			sender: new OutboundRelaySender(outbox),
			outbox,
			config: {
				modelSpec: "faux/faux-1",
				thinking: null,
				instructions: DEFAULT_ILINK_INSTRUCTIONS,
				allowedUsers: "*",
				maxTurns: 4,
				turnTimeoutMs: 10_000,
				maxDeliveryAttempts: 2,
				coalesceMs: 120,
				maxCoalesceMs: 240,
				maxBatchMessages: 2,
			},
			logger: silentLogger(),
			retryDelayMs: () => 20,
		});
		try {
			await runtime.admitUpdates({
				cursor: "",
				nextCursor: "c1",
				messages: [makeMessage({ messageId: "d1", text: "第一段", createdAt: 1_000 })],
			});

			const pollStart = Date.now();
			const pollRes = await handleIlinkDoRequest(
				ilinkDoRequest("outbox/poll", { method: "POST", body: JSON.stringify({ waitMs: 5_000 }) }),
				runtime,
			);
			assert.equal(pollRes.status, 200);
			assert.ok(Date.now() - pollStart < 1_000);
			const pollBody = (await pollRes.json()) as {
				item: unknown;
				activeTurns: number;
				nextWakeAt: number | null;
			};
			assert.equal(pollBody.item, null);
			assert.equal(pollBody.activeTurns, 1);
			assert.equal(typeof pollBody.nextWakeAt, "number");

			// Second message arrives before coalesceMs expires -> absorbed into the same turn!
			await runtime.admitUpdates({
				cursor: "c1",
				nextCursor: "c2",
				messages: [makeMessage({ messageId: "d2", text: "第二段", createdAt: 1_020 })],
			});

			// Wait for coalesce window to elapse, then drain typing + text via outbox/poll.
			await new Promise((resolve) => setTimeout(resolve, 200));
			const delivered: string[] = [];
			while (delivered.length < 1) {
				const res = await handleIlinkDoRequest(
					ilinkDoRequest("outbox/poll", { method: "POST", body: JSON.stringify({ waitMs: 3_000 }) }),
					runtime,
				);
				const body = (await res.json()) as {
					item: { id: string; kind: "text" | "typing"; delivery?: { text: string } } | null;
					nextWakeAt: number | null;
				};
				if (!body.item) {
					await new Promise((resolve) => setTimeout(resolve, 30));
					continue;
				}
				if (body.item.kind === "text" && body.item.delivery) {
					delivered.push(body.item.delivery.text);
				}
				await handleIlinkDoRequest(
					ilinkDoRequest("outbox/ack", { method: "POST", body: JSON.stringify({ id: body.item.id }) }),
					runtime,
				);
			}
			assert.deepEqual(delivered, ["防抖合并回复"]);
			assert.deepEqual(prompts, ["第一段\n\n第二段"]);
		} finally {
			await runtime.shutdown();
		}

		// 2. Reopen with direct RecordingSender: test maxBatchMessages=2 overflow splitting 3 messages into 2 turns.
		runtime = await createIlinkRuntime({
			storage: await openNodeSqliteStorage(dbPath, { prefix: "ilink_" }),
			models,
			sender,
			config: {
				modelSpec: "faux/faux-1",
				thinking: null,
				instructions: DEFAULT_ILINK_INSTRUCTIONS,
				allowedUsers: "*",
				maxTurns: 4,
				turnTimeoutMs: 10_000,
				maxDeliveryAttempts: 2,
				coalesceMs: 120,
				maxCoalesceMs: 240,
				maxBatchMessages: 2,
			},
			logger: silentLogger(),
		});
		try {
			await runtime.admitUpdates({
				cursor: "c2",
				nextCursor: "c3",
				messages: [
					makeMessage({ messageId: "o1", text: "溢1", createdAt: 2_000 }),
					makeMessage({ messageId: "o2", text: "溢2", createdAt: 2_001 }),
					makeMessage({ messageId: "o3", text: "溢3", createdAt: 2_002 }),
				],
			});
			await waitUntil(() => sender.texts.length === 2);
			assert.deepEqual(prompts.slice(1), ["溢1\n\n溢2", "溢3"]);
			assert.deepEqual(
				sender.texts.map((t) => t.text),
				["溢出第一批", "溢出第二批"],
			);

			// 3. Admit a message that enters debounce sleep, then shut down before it fires and reopen.
			await runtime.admitUpdates({
				cursor: "c3",
				nextCursor: "c4",
				messages: [makeMessage({ messageId: "r1", text: "重启前1", createdAt: 3_000 })],
			});
			await runtime.admitUpdates({
				cursor: "c4",
				nextCursor: "c5",
				messages: [makeMessage({ messageId: "r2", text: "重启前2", createdAt: 3_001 })],
			});
		} finally {
			await runtime.shutdown();
		}

		// Reopen: the debounced coalesced batch must resume and deliver once with both messages.
		runtime = await createIlinkRuntime({
			storage: await openNodeSqliteStorage(dbPath, { prefix: "ilink_" }),
			models,
			sender,
			config: {
				modelSpec: "faux/faux-1",
				thinking: null,
				instructions: DEFAULT_ILINK_INSTRUCTIONS,
				allowedUsers: "*",
				maxTurns: 4,
				turnTimeoutMs: 10_000,
				maxDeliveryAttempts: 2,
				coalesceMs: 120,
			},
			logger: silentLogger(),
		});
		try {
			await waitUntil(() => sender.texts.length === 3);
			assert.equal(prompts[3], "重启前1\n\n重启前2");
			assert.equal(sender.texts[2]?.text, "重启恢复回复");
		} finally {
			await runtime.shutdown();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cloudflareIlinkConfig parses PIG_ILINK_COALESCE_MS and PIG_ILINK_MEDIA_COALESCE_MS", () => {
	const baseEnv = {
		PIG_ILINK_SECRET: "secret",
	} as unknown as CloudflareEnv;

	assert.equal(cloudflareIlinkConfig(baseEnv).runtime.coalesceMs, DEFAULT_ILINK_COALESCE_MS);
	assert.equal(
		cloudflareIlinkConfig(baseEnv).runtime.mediaCoalesceMs,
		DEFAULT_ILINK_MEDIA_COALESCE_MS,
	);
	assert.equal(
		cloudflareIlinkConfig({ ...baseEnv, PIG_ILINK_COALESCE_MS: "0" }).runtime.coalesceMs,
		0,
	);
	assert.equal(
		cloudflareIlinkConfig({ ...baseEnv, PIG_ILINK_COALESCE_MS: "0" }).runtime.mediaCoalesceMs,
		0,
	);
	assert.equal(
		cloudflareIlinkConfig({ ...baseEnv, PIG_ILINK_COALESCE_MS: "2500" }).runtime.coalesceMs,
		2_500,
	);
	assert.equal(
		cloudflareIlinkConfig({ ...baseEnv, PIG_ILINK_MEDIA_COALESCE_MS: "12000" }).runtime
			.mediaCoalesceMs,
		12_000,
	);
	assert.throws(
		() => cloudflareIlinkConfig({ ...baseEnv, PIG_ILINK_COALESCE_MS: "-1" }),
		/PIG_ILINK_COALESCE_MS/,
	);
	assert.throws(
		() => cloudflareIlinkConfig({ ...baseEnv, PIG_ILINK_COALESCE_MS: "60000" }),
		/PIG_ILINK_COALESCE_MS/,
	);
	assert.throws(
		() => cloudflareIlinkConfig({ ...baseEnv, PIG_ILINK_COALESCE_MS: "abc" }),
		/PIG_ILINK_COALESCE_MS/,
	);
	assert.throws(
		() => cloudflareIlinkConfig({ ...baseEnv, PIG_ILINK_MEDIA_COALESCE_MS: "-5" }),
		/PIG_ILINK_MEDIA_COALESCE_MS/,
	);
});

test("media-only messages wait longer for follow-up text/voice and wake early when text or command arrives", async () => {
	const img = Buffer.from("fake-screenshot-png");
	const mediaStore: IlinkMediaStore = {
		async put() {},
		async get(key) {
			if (key !== "default/shot.png") return null;
			return {
				body: img.buffer.slice(img.byteOffset, img.byteOffset + img.byteLength),
				contentType: "image/png",
			};
		},
	};
	const seenInputs: unknown[] = [];
	const faux = fauxProvider({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
	faux.setResponses([
		(context) => {
			seenInputs.push(context.messages[context.messages.length - 1]?.content);
			return fauxAssistantMessage("看图回答：报错在第三行");
		},
		(context) => {
			seenInputs.push(context.messages[context.messages.length - 1]?.content);
			return fauxAssistantMessage("单独图片已收到");
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const sender = new RecordingSender();

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender,
		media: mediaStore,
		config: {
			modelSpec: "faux/faux-vision",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 2,
			coalesceMs: 100,
			mediaCoalesceMs: 2_000,
		},
		logger: silentLogger(),
	});

	try {
		// 1. Send image first, wait longer than coalesceMs (100ms) but shorter than mediaCoalesceMs (2000ms).
		const startedAt = Date.now();
		await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages: [
				makeMessage({
					messageId: "img-1",
					text: "[图片]",
					kinds: ["image"],
					createdAt: 1_000,
					media: [
						{
							key: "default/shot.png",
							kind: "image",
							fileName: null,
							contentType: "image/png",
							size: img.length,
						},
					],
				}),
			],
		});
		await new Promise((resolve) => setTimeout(resolve, 240));
		assert.equal(sender.texts.length, 0);

		// Follow-up text arrives: wakes sleeping turn early via signal and switches to short 100ms window!
		await runtime.admitUpdates({
			cursor: "c1",
			nextCursor: "c2",
			messages: [
				makeMessage({
					messageId: "txt-1",
					text: "帮我看看哪里报错",
					kinds: ["text"],
					createdAt: 1_240,
				}),
			],
		});
		await waitUntil(() => sender.texts.length === 1);
		// Must finish well before the original 2000ms mediaCoalesceMs deadline.
		assert.ok(Date.now() - startedAt < 1_200);
		assert.equal(sender.texts[0]?.text, "看图回答：报错在第三行");
		assert.equal(seenInputs.length, 1);
		assert(Array.isArray(seenInputs[0]));
		const parts = seenInputs[0] as Array<{ type: string; text?: string; data?: string }>;
		assert.match(parts[0]?.text ?? "", /\[图片\][\s\S]*\n\n帮我看看哪里报错$/);
		assert.equal(parts[1]?.type, "image");
		assert.deepEqual(Buffer.from(parts[1]?.data ?? "", "base64"), img);

		// 2. Image followed quickly by /new wakes immediately instead of waiting out 2000ms.
		const cmdStart = Date.now();
		await runtime.admitUpdates({
			cursor: "c2",
			nextCursor: "c3",
			messages: [
				makeMessage({
					messageId: "img-2",
					text: "[图片]",
					kinds: ["image"],
					createdAt: 2_000,
					media: [
						{
							key: "default/shot.png",
							kind: "image",
							fileName: null,
							contentType: "image/png",
							size: img.length,
						},
					],
				}),
			],
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		await runtime.admitUpdates({
			cursor: "c3",
			nextCursor: "c4",
			messages: [makeMessage({ messageId: "cmd-1", text: "/new", kinds: ["text"], createdAt: 2_050 })],
		});
		await waitUntil(() => sender.texts.length === 3);
		assert.ok(Date.now() - cmdStart < 1_000);
		assert.equal(sender.texts[1]?.text, "单独图片已收到");
		assert.equal(sender.texts[2]?.text, "好的，已开始新的对话。");
	} finally {
		await runtime.shutdown();
	}
});

test("multi-peer batch creates new tasks and signals multiple sleeping turns without ReadAfterWrite", async () => {
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage("回复-1"),
		fauxAssistantMessage("回复-2"),
		fauxAssistantMessage("回复-3"),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const sender = new RecordingSender();

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender,
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 2,
			coalesceMs: 80,
			mediaCoalesceMs: 2_000,
		},
		logger: silentLogger(),
	});

	try {
		// Put both bob and carol into mediaCoalesceMs sleep.
		await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages: [
				makeMessage({
					messageId: "bob-img",
					fromUserId: "bob@im.wechat",
					text: "[图片]",
					kinds: ["image"],
					createdAt: 1_000,
				}),
				makeMessage({
					messageId: "carol-img",
					fromUserId: "carol@im.wechat",
					text: "[图片]",
					kinds: ["image"],
					createdAt: 1_001,
				}),
			],
		});
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(sender.texts.length, 0);

		// Single batch mixes: alice creating a new task BEFORE bob shortens his sleeping turn
		// AND carol seals her sleeping turn with /new (two signals + two new tasks in one commit!).
		const startedAt = Date.now();
		const admitted = await runtime.admitUpdates({
			cursor: "c1",
			nextCursor: "c2",
			messages: [
				makeMessage({
					messageId: "alice-1",
					fromUserId: "alice@im.wechat",
					text: "新用户消息",
					kinds: ["text"],
					createdAt: 1_100,
				}),
				makeMessage({
					messageId: "bob-txt",
					fromUserId: "bob@im.wechat",
					text: "补充说明",
					kinds: ["text"],
					createdAt: 1_101,
				}),
				makeMessage({
					messageId: "carol-new",
					fromUserId: "carol@im.wechat",
					text: "/new",
					kinds: ["text"],
					createdAt: 1_102,
				}),
			],
		});
		assert.equal(admitted.admitted, 3);

		// All 4 replies (alice, bob combined, carol image, carol /new) finish well before 2000ms.
		await waitUntil(() => sender.texts.length === 4);
		assert.ok(Date.now() - startedAt < 1_200);
		const carolTexts = sender.texts.filter((t) => t.peerId === "carol@im.wechat").map((t) => t.text);
		assert.equal(carolTexts.length, 2);
		assert.equal(carolTexts[1], "好的，已开始新的对话。");
	} finally {
		await runtime.shutdown();
	}
});

test("relay pollOnce bridges multi-message attachments concurrently up to mediaConcurrency and preserves order", async () => {
	const aesKeyHex = "0123456789abcdef0123456789abcdef";
	const aesKey = Buffer.from(aesKeyHex, "hex");
	const makePng = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(tag)]);
	const payloads = new Map<string, { plaintext: Buffer; ciphertext: Buffer; delayMs: number }>([
		["p1-0", { plaintext: makePng("msg1-att0"), ciphertext: encryptIlinkMedia(makePng("msg1-att0"), aesKey), delayMs: 80 }],
		["p1-1", { plaintext: makePng("msg1-att1"), ciphertext: encryptIlinkMedia(makePng("msg1-att1"), aesKey), delayMs: 60 }],
		["p1-2", { plaintext: makePng("msg1-att2"), ciphertext: encryptIlinkMedia(makePng("msg1-att2"), aesKey), delayMs: 40 }],
		["p2-0", { plaintext: makePng("msg2-att0"), ciphertext: encryptIlinkMedia(makePng("msg2-att0"), aesKey), delayMs: 70 }],
		["p2-1", { plaintext: makePng("msg2-att1"), ciphertext: encryptIlinkMedia(makePng("msg2-att1"), aesKey), delayMs: 40 }],
	]);

	let inFlight = 0;
	let maxInFlight = 0;
	let polls = 0;
	const uploadedByKey = new Map<string, Buffer>();
	const postedBatches: IlinkInboundMessage[][] = [];

	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(typeof input === "string" ? input : input.toString());
		if (url.pathname === "/ilink/bot/msg/notifystart" || url.pathname === "/ilink/bot/msg/notifystop") {
			return Response.json({ ret: 0 });
		}
		if (url.pathname === "/ilink/bot/getupdates") {
			polls += 1;
			if (polls === 1) {
				return Response.json({
					ret: 0,
					get_updates_buf: "cursor-batch-1",
					msgs: [
						{
							message_id: "msg-1",
							from_user_id: "alice@im.wechat",
							context_token: "ctx-1",
							create_time_ms: 1_000,
							message_type: IlinkMessageType.user,
							item_list: ["p1-0", "p1-1", "p1-2"].map((param) => ({
								type: IlinkItemType.image,
								image_item: { aeskey: aesKeyHex, media: { encrypt_query_param: param } },
							})),
						},
						{
							message_id: "msg-2",
							from_user_id: "alice@im.wechat",
							context_token: "ctx-2",
							create_time_ms: 1_001,
							message_type: IlinkMessageType.user,
							item_list: ["p2-0", "p2-1"].map((param) => ({
								type: IlinkItemType.image,
								image_item: { aeskey: aesKeyHex, media: { encrypt_query_param: param } },
							})),
						},
					],
				});
			}
			return new Promise<Response>((_resolve, reject) => {
				const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
				if (init?.signal?.aborted) {
					onAbort();
					return;
				}
				init?.signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
		if (url.pathname === "/download") {
			const param = url.searchParams.get("encrypted_query_param") ?? "";
			const entry = payloads.get(param);
			assert(entry, `unexpected download param: ${param}`);
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			try {
				await new Promise((resolve) => setTimeout(resolve, entry.delayMs));
				return new Response(Uint8Array.from(entry.ciphertext), {
					status: 200,
					headers: { "content-type": "application/octet-stream" },
				});
			} finally {
				inFlight -= 1;
			}
		}
		return new Response("not found", { status: 404 });
	};

	const fakeWorker = {
		async state() {
			return {
				status: "active" as const,
				transport: "outbound" as const,
				mediaEnabled: true,
				cursor: "",
				credentials: {
					botToken: "tok-parallel",
					baseUrl: "https://ilink.test",
					botId: "bot@im.bot",
					ownerUserId: "alice@im.wechat",
				},
				activeTurns: 0,
				nextWakeAt: null,
			};
		},
		async putMedia(key: string, bytes: Uint8Array) {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			try {
				await new Promise((resolve) => setTimeout(resolve, 20));
				const fullKey = `default/${key}`;
				uploadedByKey.set(fullKey, Buffer.from(bytes));
				return { ok: true as const, key: fullKey, size: bytes.byteLength };
			} finally {
				inFlight -= 1;
			}
		},
		async postUpdates(batch: { cursor: string; nextCursor: string; messages: IlinkInboundMessage[] }) {
			postedBatches.push(batch.messages);
			return {
				admitted: batch.messages.length,
				duplicates: 0,
				ignored: 0,
				cursorAccepted: true,
				cursor: batch.nextCursor,
				activeTurns: 0,
				nextWakeAt: null,
			};
		},
		async postStatus() {
			return { ok: true as const };
		},
		async pollOutbox() {
			return { item: null, activeTurns: 0, nextWakeAt: null };
		},
		async ackOutbox() {
			return { ok: true as const, activeTurns: 0, nextWakeAt: null };
		},
	} as unknown as IlinkWorkerClient;

	const relay = await startRelay({
		port: null,
		secret: "parallel-secret",
		worker: fakeWorker,
		fetch: mockFetch,
		cdnBaseUrl: "https://cdn.test",
		logger: silentLogger(),
		mediaConcurrency: 2,
		minEmptyPollMs: 0,
	});

	try {
		await waitUntil(() => postedBatches.length === 1);

		assert.equal(maxInFlight, 2);

		const batch = postedBatches[0]!;
		assert.deepEqual(
			batch.map((m) => m.messageId),
			["msg-1", "msg-2"],
		);
		assert.deepEqual(
			batch[0]?.media?.map((ref) => uploadedByKey.get(ref.key)?.toString("utf8").slice(4)),
			["msg1-att0", "msg1-att1", "msg1-att2"],
		);
		assert.deepEqual(
			batch[1]?.media?.map((ref) => uploadedByKey.get(ref.key)?.toString("utf8").slice(4)),
			["msg2-att0", "msg2-att1"],
		);
	} finally {
		await relay.close();
	}
});

test("relay bridgeInboundMedia isolates attachment failures, preserves sibling order, and logs warning", async () => {
	const aesKeyHex = "0123456789abcdef0123456789abcdef";
	const aesKey = Buffer.from(aesKeyHex, "hex");
	const png0 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("ok-0")]);
	const png2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("ok-2")]);
	const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
	const logger: Logger = {
		debug: () => {},
		info: () => {},
		warn: (message, fields) => {
			warnings.push(fields ? { message, fields } : { message });
		},
		error: () => {},
		child: () => logger,
	};

	let polls = 0;
	const uploadedByKey = new Map<string, Buffer>();
	const postedBatches: IlinkInboundMessage[][] = [];

	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(typeof input === "string" ? input : input.toString());
		if (url.pathname === "/ilink/bot/msg/notifystart" || url.pathname === "/ilink/bot/msg/notifystop") {
			return Response.json({ ret: 0 });
		}
		if (url.pathname === "/ilink/bot/getupdates") {
			polls += 1;
			if (polls === 1) {
				return Response.json({
					ret: 0,
					get_updates_buf: "cursor-partial-1",
					msgs: [
						{
							message_id: "msg-partial",
							from_user_id: "alice@im.wechat",
							context_token: "ctx-p",
							create_time_ms: 2_000,
							message_type: IlinkMessageType.user,
							item_list: ["ok-0", "bad-1", "ok-2"].map((param) => ({
								type: IlinkItemType.image,
								image_item: { aeskey: aesKeyHex, media: { encrypt_query_param: param } },
							})),
						},
					],
				});
			}
			return new Promise<Response>((_resolve, reject) => {
				const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
				if (init?.signal?.aborted) {
					onAbort();
					return;
				}
				init?.signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
		if (url.pathname === "/download") {
			const param = url.searchParams.get("encrypted_query_param") ?? "";
			if (param === "bad-1") {
				return new Response("upstream failure", { status: 500 });
			}
			const plaintext = param === "ok-0" ? png0 : png2;
			await new Promise((resolve) => setTimeout(resolve, param === "ok-0" ? 40 : 10));
			return new Response(Uint8Array.from(encryptIlinkMedia(plaintext, aesKey)), {
				status: 200,
				headers: { "content-type": "application/octet-stream" },
			});
		}
		return new Response("not found", { status: 404 });
	};

	const fakeWorker = {
		async state() {
			return {
				status: "active" as const,
				transport: "outbound" as const,
				mediaEnabled: true,
				cursor: "",
				credentials: {
					botToken: "tok-partial",
					baseUrl: "https://ilink.test",
					botId: "bot@im.bot",
					ownerUserId: "alice@im.wechat",
				},
				activeTurns: 0,
				nextWakeAt: null,
			};
		},
		async putMedia(key: string, bytes: Uint8Array) {
			const fullKey = `default/${key}`;
			uploadedByKey.set(fullKey, Buffer.from(bytes));
			return { ok: true as const, key: fullKey, size: bytes.byteLength };
		},
		async postUpdates(batch: { cursor: string; nextCursor: string; messages: IlinkInboundMessage[] }) {
			postedBatches.push(batch.messages);
			return {
				admitted: batch.messages.length,
				duplicates: 0,
				ignored: 0,
				cursorAccepted: true,
				cursor: batch.nextCursor,
				activeTurns: 0,
				nextWakeAt: null,
			};
		},
		async postStatus() {
			return { ok: true as const };
		},
		async pollOutbox() {
			return { item: null, activeTurns: 0, nextWakeAt: null };
		},
		async ackOutbox() {
			return { ok: true as const, activeTurns: 0, nextWakeAt: null };
		},
	} as unknown as IlinkWorkerClient;

	const relay = await startRelay({
		port: null,
		secret: "partial-secret",
		worker: fakeWorker,
		fetch: mockFetch,
		cdnBaseUrl: "https://cdn.test",
		logger,
		mediaConcurrency: 3,
		minEmptyPollMs: 0,
	});

	try {
		await waitUntil(() => postedBatches.length === 1);
		const msg = postedBatches[0]?.[0];
		assert(msg);
		assert.deepEqual(
			msg.media?.map((ref) => uploadedByKey.get(ref.key)?.toString("utf8").slice(4)),
			["ok-0", "ok-2"],
		);
		assert.ok(
			warnings.some(
				(w) =>
					w.message === "Could not bridge inbound iLink media; keeping text placeholder" &&
					w.fields?.messageId === "msg-partial" &&
					w.fields?.kind === "image",
			),
		);
	} finally {
		await relay.close();
	}
});

test("buildUserInput fetches up to 4 R2 images concurrently, preserves order, and backfills only on failure or skip", async () => {
	const toArrayBuffer = (text: string): ArrayBuffer => {
		const buf = Buffer.from(text);
		return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
	};

	// Part A: 1 non-image + 5 valid images -> fetches first 4 concurrently, skips non-image and 5th image.
	const delaysA = new Map<string, number>([
		["img-1", 80],
		["img-2", 60],
		["img-3", 40],
		["img-4", 70],
		["img-5", 10],
	]);
	let inFlightA = 0;
	let maxInFlightA = 0;
	const requestedA: string[] = [];
	const mediaA: IlinkMediaStore = {
		async put() {},
		async get(key) {
			requestedA.push(key);
			inFlightA += 1;
			maxInFlightA = Math.max(maxInFlightA, inFlightA);
			try {
				await new Promise((resolve) => setTimeout(resolve, delaysA.get(key) ?? 10));
				return { body: toArrayBuffer(key), contentType: "image/png" };
			} finally {
				inFlightA -= 1;
			}
		},
	};

	const resultA = await buildUserInput(
		{ media: mediaA, logger: silentLogger() },
		{
			text: "看看这几张图",
			media: [
				{ key: "doc-1", kind: "file", fileName: "spec.pdf", contentType: "application/pdf", size: 100 },
				{ key: "img-1", kind: "image", fileName: null, contentType: "image/png", size: 5 },
				{ key: "img-2", kind: "image", fileName: null, contentType: "image/png", size: 5 },
				{ key: "img-3", kind: "image", fileName: null, contentType: "image/png", size: 5 },
				{ key: "img-4", kind: "image", fileName: null, contentType: "image/png", size: 5 },
				{ key: "img-5", kind: "image", fileName: null, contentType: "image/png", size: 5 },
			],
		},
		true,
	);

	assert.equal(maxInFlightA, 4);
	assert.deepEqual(requestedA, ["img-1", "img-2", "img-3", "img-4"]);
	assert(Array.isArray(resultA));
	assert.deepEqual(
		resultA
			.filter((part): part is { type: "image"; data: string; mimeType: string } => part.type === "image")
			.map((part) => Buffer.from(part.data, "base64").toString("utf8")),
		["img-1", "img-2", "img-3", "img-4"],
	);

	// Part B: earlier images missing, oversized, or failing -> logs warning and backfills from 5th & 6th in order.
	const warningsB: Array<{ message: string; fields?: Record<string, unknown> }> = [];
	const loggerB: Logger = {
		debug: () => {},
		info: () => {},
		warn: (message, fields) => {
			warningsB.push(fields ? { message, fields } : { message });
		},
		error: () => {},
		child: () => loggerB,
	};
	const requestedB: string[] = [];
	const mediaB: IlinkMediaStore = {
		async put() {},
		async get(key) {
			requestedB.push(key);
			await new Promise((resolve) => setTimeout(resolve, key === "img-1" ? 30 : 10));
			if (key === "img-2") return null;
			if (key === "img-3") return { body: new ArrayBuffer(4 * 1024 * 1024 + 1), contentType: "image/png" };
			if (key === "img-4") throw new Error("r2 read failed");
			if (key === "img-5") {
				return {
					get body(): ArrayBuffer {
						throw new Error("corrupt r2 buffer");
					},
					contentType: "image/png",
				};
			}
			return { body: toArrayBuffer(key), contentType: "image/png" };
		},
	};

	const resultB = await buildUserInput(
		{ media: mediaB, logger: loggerB },
		{
			text: "补齐图片",
			media: ["img-1", "img-2", "img-3", "img-4", "img-5", "img-6", "img-7"].map((key) => ({
				key,
				kind: "image",
				fileName: null,
				contentType: "image/png",
				size: 5,
			})),
		},
		true,
	);
	assert.deepEqual(requestedB, ["img-1", "img-2", "img-3", "img-4", "img-5", "img-6", "img-7"]);
	assert.ok(
		warningsB.some(
			(w) =>
				w.message === "Could not read WeChat image from R2 for model input" &&
				w.fields?.key === "img-4",
		),
	);
	assert.ok(
		warningsB.some(
			(w) =>
				w.message === "Could not read WeChat image from R2 for model input" &&
				w.fields?.key === "img-5",
		),
	);
	assert(Array.isArray(resultB));
	assert.deepEqual(
		resultB
			.filter((part): part is { type: "image"; data: string; mimeType: string } => part.type === "image")
			.map((part) => Buffer.from(part.data, "base64").toString("utf8")),
		["img-1", "img-6", "img-7"],
	);
});

test("buildUserInput pre-filters oversized refs, backfills valid images, guards zero/under-reported sizes, and encodes binary base64", async () => {
	const maxBytes = 4 * 1024 * 1024;
	const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
		const copy = new Uint8Array(bytes.byteLength);
		copy.set(bytes);
		return copy.buffer;
	};

	// All oversized -> zero mediaStore.get calls, falls back to plain text.
	const requestedAllOversized: string[] = [];
	const allOversizedStore: IlinkMediaStore = {
		async put() {},
		async get(key) {
			requestedAllOversized.push(key);
			return { body: new ArrayBuffer(1), contentType: "image/png" };
		},
	};
	const allOversizedResult = await buildUserInput(
		{ media: allOversizedStore, logger: silentLogger() },
		{
			text: "全是超大图",
			media: [
				{ key: "big-1", kind: "image", fileName: null, contentType: "image/png", size: maxBytes + 1 },
				{ key: "big-2", kind: "image", fileName: null, contentType: "image/jpeg", size: 20 * 1024 * 1024 },
			],
		},
		true,
	);
	assert.equal(allOversizedResult, "全是超大图");
	assert.deepEqual(requestedAllOversized, []);

	// Mixed oversized and valid refs (including exact 4 MiB boundary and >32 KiB binary bytes):
	// skips oversized refs before slicing so 4 valid images are fetched without touching oversized keys.
	const binaryBytes = new Uint8Array(40 * 1024);
	for (let i = 0; i < binaryBytes.length; i += 1) {
		binaryBytes[i] = i & 0xff;
	}
	const exactBoundaryBytes = new Uint8Array(maxBytes);
	exactBoundaryBytes[0] = 0x89;
	exactBoundaryBytes[maxBytes - 1] = 0x42;

	const requestedMixed: string[] = [];
	let inFlightMixed = 0;
	let maxInFlightMixed = 0;
	let releaseMixedGate!: () => void;
	const mixedGate = new Promise<void>((resolve) => {
		releaseMixedGate = resolve;
	});
	const mixedStore: IlinkMediaStore = {
		async put() {},
		async get(key) {
			requestedMixed.push(key);
			inFlightMixed += 1;
			maxInFlightMixed = Math.max(maxInFlightMixed, inFlightMixed);
			if (requestedMixed.length === 4) {
				releaseMixedGate();
			}
			try {
				await mixedGate;
				if (key === "valid-binary") {
					return { body: toArrayBuffer(binaryBytes), contentType: "image/png" };
				}
				if (key === "valid-boundary") {
					return { body: toArrayBuffer(exactBoundaryBytes), contentType: "image/png" };
				}
				return { body: toArrayBuffer(Buffer.from(key)), contentType: "image/png" };
			} finally {
				inFlightMixed -= 1;
			}
		},
	};
	const mixedResult = await buildUserInput(
		{ media: mixedStore, logger: silentLogger() },
		{
			text: "混合图片",
			media: [
				{ key: "oversized-1", kind: "image", fileName: null, contentType: "image/png", size: 20 * 1024 * 1024 },
				{ key: "valid-binary", kind: "image", fileName: null, contentType: "image/png", size: binaryBytes.byteLength },
				{ key: "oversized-2", kind: "image", fileName: null, contentType: "image/png", size: maxBytes + 1 },
				{ key: "valid-boundary", kind: "image", fileName: null, contentType: "image/png", size: maxBytes },
				{ key: "valid-3", kind: "image", fileName: null, contentType: "image/png", size: 7 },
				{ key: "valid-4", kind: "image", fileName: null, contentType: "image/png", size: 7 },
				{ key: "valid-5", kind: "image", fileName: null, contentType: "image/png", size: 7 },
			],
		},
		true,
	);
	assert.equal(maxInFlightMixed, 4);
	assert.deepEqual(requestedMixed, ["valid-binary", "valid-boundary", "valid-3", "valid-4"]);
	assert(Array.isArray(mixedResult));
	const mixedImages = mixedResult.filter(
		(part): part is { type: "image"; data: string; mimeType: string } => part.type === "image",
	);
	assert.equal(mixedImages.length, 4);
	assert.equal(mixedImages[0]!.data, Buffer.from(binaryBytes).toString("base64"));
	assert.equal(mixedImages[1]!.data, Buffer.from(exactBoundaryBytes).toString("base64"));
	assert.equal(Buffer.from(mixedImages[2]!.data, "base64").toString("utf8"), "valid-3");
	assert.equal(Buffer.from(mixedImages[3]!.data, "base64").toString("utf8"), "valid-4");

	// Zero or under-reported ref.size falls through to mediaStore.get and remains guarded post-fetch.
	const requestedFallback: string[] = [];
	const fallbackStore: IlinkMediaStore = {
		async put() {},
		async get(key) {
			requestedFallback.push(key);
			if (key === "zero-empty") return { body: new ArrayBuffer(0), contentType: "image/png" };
			if (key === "zero-oversized") return { body: new ArrayBuffer(maxBytes + 1), contentType: "image/png" };
			if (key === "underreported-oversized") {
				return { body: new ArrayBuffer(maxBytes + 1), contentType: "image/png" };
			}
			return { body: toArrayBuffer(Buffer.from(key)), contentType: "image/png" };
		},
	};
	const fallbackResult = await buildUserInput(
		{ media: fallbackStore, logger: silentLogger() },
		{
			text: "元数据回退",
			media: [
				{ key: "zero-empty", kind: "image", fileName: null, contentType: "image/png", size: 0 },
				{ key: "zero-oversized", kind: "image", fileName: null, contentType: "image/png", size: 0 },
				{ key: "underreported-oversized", kind: "image", fileName: null, contentType: "image/png", size: 128 },
				{ key: "zero-valid", kind: "image", fileName: null, contentType: "image/png", size: 0 },
			],
		},
		true,
	);
	assert.deepEqual(requestedFallback, [
		"zero-empty",
		"zero-oversized",
		"underreported-oversized",
		"zero-valid",
	]);
	assert(Array.isArray(fallbackResult));
	assert.deepEqual(
		fallbackResult
			.filter((part): part is { type: "image"; data: string; mimeType: string } => part.type === "image")
			.map((part) => Buffer.from(part.data, "base64").toString("utf8")),
		["zero-valid"],
	);
});

test("produceAnswer overlaps setTyping(true) with modelAnswer and settles typing(true) before deliverPhase setTyping(false)", async () => {
	let typingTrueResolvedAt: number | null = null;
	let typingFalseStartedAt: number | null = null;
	let modelStartedBeforeTypingResolved = false;
	let failNextTypingTrue = false;
	let releaseTypingTrue: (() => void) | null = null;
	const newTypingGate = () =>
		new Promise<void>((resolve) => {
			releaseTypingTrue = resolve;
		});
	let typingTrueGate = newTypingGate();

	const sentTexts: IlinkTextDelivery[] = [];
	const sender: IlinkSender = {
		async sendText(delivery) {
			sentTexts.push(delivery);
		},
		async setTyping(update) {
			if (update.typing) {
				await typingTrueGate;
				if (failNextTypingTrue) {
					typingTrueResolvedAt = Date.now();
					throw new IlinkDeliveryError("typing failed", true);
				}
				typingTrueResolvedAt = Date.now();
				return;
			}
			typingFalseStartedAt = Date.now();
		},
	};

	const imgBytes = Buffer.from("delayed-image-bytes");
	const mediaStore: IlinkMediaStore = {
		async put() {},
		async get() {
			return {
				body: imgBytes.buffer.slice(imgBytes.byteOffset, imgBytes.byteOffset + imgBytes.byteLength),
				contentType: "image/png",
			};
		},
	};

	const faux = fauxProvider({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
	faux.setResponses([
		() => {
			modelStartedBeforeTypingResolved = typingTrueResolvedAt === null;
			releaseTypingTrue?.();
			return fauxAssistantMessage("第一轮并发回复");
		},
		() => {
			releaseTypingTrue?.();
			return fauxAssistantMessage("typing失败也不影响回复");
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender,
		media: mediaStore,
		config: {
			modelSpec: "faux/faux-vision",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 2,
		},
		logger: silentLogger(),
	});

	try {
		await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages: [
				makeMessage({
					messageId: "overlap-1",
					text: "测试并发typing",
					media: [
						{
							key: "default/img.png",
							kind: "image",
							fileName: null,
							contentType: "image/png",
							size: imgBytes.length,
						},
					],
				}),
			],
		});
		await waitUntil(() => typingFalseStartedAt !== null);

		assert.equal(sentTexts.length, 1);
		assert.equal(sentTexts[0]?.text, "第一轮并发回复");
		assert.equal(modelStartedBeforeTypingResolved, true);
		assert(typingTrueResolvedAt !== null && typingFalseStartedAt !== null);
		assert.ok(
			typingFalseStartedAt >= typingTrueResolvedAt,
			"setTyping(false) must not fire before setTyping(true) settles",
		);

		// Failing setTyping(true) must never fail the turn or block delivery.
		failNextTypingTrue = true;
		typingTrueResolvedAt = null;
		typingFalseStartedAt = null;
		typingTrueGate = newTypingGate();
		await runtime.admitUpdates({
			cursor: "c1",
			nextCursor: "c2",
			messages: [makeMessage({ messageId: "overlap-2", text: "typing失败测试" })],
		});
		await waitUntil(() => sentTexts.length === 2 && typingFalseStartedAt !== null);
		assert.equal(sentTexts[1]?.text, "typing失败也不影响回复");
		assert(typingTrueResolvedAt !== null && typingFalseStartedAt !== null);
		assert.ok(typingFalseStartedAt >= typingTrueResolvedAt);
	} finally {
		await runtime.shutdown();
	}
});

test("relay skips CDN download and R2 upload for unauthorized senders, bridges allowed senders, and caps per-message items", async () => {
	const secret = "relay-media-auth-secret";
	const aesKey = Buffer.from("00112233445566778899aabbccddeeff", "hex");
	const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
	const ciphertext = encryptIlinkMedia(pngBytes, aesKey);
	const storedObjects = new Map<string, { body: ArrayBuffer; contentType: string }>();
	const mediaStore: IlinkMediaStore = {
		async put(key, data, contentType) {
			storedObjects.set(key, { body: data.slice(0), contentType });
		},
		async get(key) {
			return storedObjects.get(key) ?? null;
		},
	};

	const outbox = new OutboxBridge({ textTimeoutMs: 5_000, typingTimeoutMs: 2_000 });
	const faux = fauxProvider({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
	faux.setResponses([fauxAssistantMessage("收到图片了")]);
	const models = createModels();
	models.setProvider(faux.provider);

	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender: new OutboundRelaySender(outbox),
		outbox,
		media: mediaStore,
		mediaEnabled: true,
		config: {
			modelSpec: "faux/faux-vision",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: null,
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 2,
		},
		logger: silentLogger(),
	});

	await runtime.setCredentials({
		botToken: "tok-media-auth",
		baseUrl: ILINK_DEFAULT_BASE_URL,
		botId: "bot-media@im.bot",
		ownerUserId: "owner@im.wechat",
	});
	assert.equal((await runtime.relayState()).allowedUsers, null);

	let cdnDownloadCount = 0;
	let stage: "unauthorized" | "owner" | "idle" = "unauthorized";
	const imageItem = (idx: number) => ({
		type: IlinkItemType.image,
		image_item: {
			aeskey: aesKey.toString("hex"),
			media: { encrypt_query_param: `enc-param-${idx}` },
		},
	});

	const ilinkAndCdnFetch: typeof fetch = async (input) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.includes("/download?encrypted_query_param=")) {
			cdnDownloadCount += 1;
			return new Response(new Uint8Array(ciphertext), {
				status: 200,
				headers: { "content-type": "application/octet-stream" },
			});
		}
		if (url.includes("/ilink/bot/getupdates")) {
			if (stage === "unauthorized") {
				stage = "idle";
				return Response.json({
					ret: 0,
					get_updates_buf: "cursor-unauth",
					msgs: [
						{
							message_id: "unauth-img-1",
							from_user_id: "unauthorized-user@im.wechat",
							context_token: "ctx-unauth",
							create_time_ms: Date.now(),
							message_type: IlinkMessageType.user,
							item_list: [imageItem(0)],
						},
					],
				});
			}
			if (stage === "owner") {
				stage = "idle";
				return Response.json({
					ret: 0,
					get_updates_buf: "cursor-owner",
					msgs: [
						{
							message_id: "owner-img-1",
							from_user_id: "owner@im.wechat",
							context_token: "ctx-owner",
							create_time_ms: Date.now(),
							message_type: IlinkMessageType.user,
							item_list: Array.from({ length: 18 }, (_, i) => imageItem(i)),
						},
					],
				});
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
			return Response.json({ ret: 0, get_updates_buf: "cursor-idle", msgs: [] });
		}
		if (url.includes("/ilink/bot/getconfig")) {
			return Response.json({ ret: 0, typing_ticket: "tt-media" });
		}
		if (url.includes("/ilink/bot/sendmessage")) {
			return Response.json({ ret: 0, message_id: "sent-media-1" });
		}
		return Response.json({ ret: 0 });
	};

	const workerFetch: typeof fetch = async (input, init) => {
		const request = input instanceof Request ? input : new Request(input, init);
		const url = new URL(request.url);
		return routeIlinkRequest(request, url, {
			secret,
			adminToken: undefined,
			now: () => Date.now(),
			media: mediaStore,
			forward: (_account, operation, forward) =>
				handleIlinkDoRequest(ilinkDoRequest(operation, forward), runtime),
		});
	};

	const relay = await startRelay({
		port: null,
		secret,
		worker: new IlinkWorkerClient({
			workerUrl: "https://worker.test",
			secret,
			account: "default",
			fetch: workerFetch,
		}),
		fetch: ilinkAndCdnFetch,
		logger: silentLogger(),
		minEmptyPollMs: 0,
		outboxWaitMs: 1_000,
	});

	try {
		await waitUntil(() => relay.status().batches === 1);
		assert.equal(cdnDownloadCount, 0);
		assert.equal(storedObjects.size, 0);
		assert.equal((await runtime.relayState()).cursor, "cursor-unauth");

		stage = "owner";
		await waitUntil(() => relay.status().batches === 2);
		assert.equal(cdnDownloadCount, 16);
		assert.equal(storedObjects.size, 16);
		await waitUntil(async () => (await runtime.activeTurns()) === 0);
	} finally {
		await relay.close();
		await runtime.shutdown();
	}
});

test("downloadAndDecryptMedia enforces maxBytes via Content-Length and bounded streaming", async () => {
	const descriptor = {
		kind: "image",
		encryptQueryParam: "abc",
		fullUrl: null,
		aesKey: null,
		fileName: null,
		contentType: "image/jpeg",
	};

	// Default 20 MiB cap rejects 20 MiB + 1 byte without buffering the full payload.
	await assert.rejects(
		() =>
			downloadAndDecryptMedia(descriptor, {
				fetch: async () => new Response(new Uint8Array(20 * 1024 * 1024 + 1), { status: 200 }),
			}),
		/exceeds maximum size/,
	);

	// Content-Length header exceeding maxBytes rejects early before reading body chunks.
	let contentLengthChunksPulled = 0;
	let contentLengthAborted = false;
	await assert.rejects(
		() =>
			downloadAndDecryptMedia(descriptor, {
				maxBytes: 128,
				fetch: async (_input, init) => {
					init?.signal?.addEventListener("abort", () => {
						contentLengthAborted = true;
					});
					const body = new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								contentLengthChunksPulled += 1;
								controller.enqueue(new Uint8Array(256));
								controller.close();
							},
						},
						{ highWaterMark: 0 },
					);
					return new Response(body, {
						status: 200,
						headers: { "content-length": "256" },
					});
				},
			}),
		/exceeds maximum size/,
	);
	assert.equal(contentLengthChunksPulled, 0);
	assert.equal(contentLengthAborted, true);

	// Streaming response without Content-Length aborts as soon as accumulated bytes exceed maxBytes.
	let streamedChunksPulled = 0;
	let streamAborted = false;
	await assert.rejects(
		() =>
			downloadAndDecryptMedia(descriptor, {
				maxBytes: 128,
				fetch: async (_input, init) => {
					init?.signal?.addEventListener("abort", () => {
						streamAborted = true;
					});
					const body = new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								streamedChunksPulled += 1;
								if (streamedChunksPulled > 5) {
									controller.close();
									return;
								}
								controller.enqueue(new Uint8Array(64));
							},
						},
						{ highWaterMark: 0 },
					);
					return new Response(body, { status: 200 });
				},
			}),
		/exceeds maximum size/,
	);
	assert.equal(streamedChunksPulled, 3);
	assert.equal(streamAborted, true);

	// Payloads within maxBytes still download and decrypt cleanly.
	const aesKey = Buffer.from("00112233445566778899aabbccddeeff", "hex");
	const plaintext = Buffer.from("hello-bounded-media");
	const encrypted = encryptIlinkMedia(plaintext, aesKey);
	const decrypted = await downloadAndDecryptMedia(
		{ ...descriptor, aesKey },
		{
			maxBytes: encrypted.byteLength,
			fetch: async () => new Response(new Uint8Array(encrypted), { status: 200 }),
		},
	);
	assert.deepEqual(decrypted, plaintext);
});

test("src/ilink/ has zero import cycles and src/ilink/relay/ never pulls durable runtime modules", () => {
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const ilinkDir = join(repoRoot, "src/ilink");
	const relayDir = join(ilinkDir, "relay");

	function collectTsFiles(dir: string): string[] {
		const files: string[] = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				files.push(...collectTsFiles(full));
			} else if (entry.isFile() && entry.name.endsWith(".ts")) {
				files.push(full);
			}
		}
		return files.sort();
	}

	interface ParsedImport {
		specifier: string;
		isTypeOnly: boolean;
	}

	function parseModuleImports(filePath: string): ParsedImport[] {
		const source = readFileSync(filePath, "utf8");
		const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
		const imports: ParsedImport[] = [];
		const visit = (node: ts.Node) => {
			if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
				const clause = node.importClause;
				const isTypeOnly =
					clause !== undefined &&
					(clause.isTypeOnly ||
						(clause.name === undefined &&
							clause.namedBindings !== undefined &&
							ts.isNamedImports(clause.namedBindings) &&
							clause.namedBindings.elements.length > 0 &&
							clause.namedBindings.elements.every((el) => el.isTypeOnly)));
				imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
			} else if (
				ts.isExportDeclaration(node) &&
				node.moduleSpecifier &&
				ts.isStringLiteral(node.moduleSpecifier)
			) {
				const isTypeOnly =
					node.isTypeOnly ||
					(node.exportClause !== undefined &&
						ts.isNamedExports(node.exportClause) &&
						node.exportClause.elements.length > 0 &&
						node.exportClause.elements.every((el) => el.isTypeOnly));
				imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
			}
			ts.forEachChild(node, visit);
		};
		visit(sf);
		return imports;
	}

	const toRepoRel = (filePath: string) => relative(repoRoot, filePath).replaceAll("\\", "/");
	const ilinkFiles = collectTsFiles(ilinkDir);
	const ilinkFileSet = new Set(ilinkFiles);

	// 1. Detect any cycle (value or type) across all files in src/ilink/.
	const state = new Map<string, "visiting" | "visited">();
	const stack: string[] = [];
	const cycles: string[] = [];

	function dfs(filePath: string): void {
		state.set(filePath, "visiting");
		stack.push(filePath);
		for (const imp of parseModuleImports(filePath)) {
			if (!imp.specifier.startsWith(".")) continue;
			const target = resolve(dirname(filePath), imp.specifier);
			if (!ilinkFileSet.has(target)) continue;
			const targetState = state.get(target);
			if (targetState === "visiting") {
				const cycleStart = stack.indexOf(target);
				cycles.push([...stack.slice(cycleStart), target].map(toRepoRel).join(" -> "));
			} else if (!targetState) {
				dfs(target);
			}
		}
		stack.pop();
		state.set(filePath, "visited");
	}

	for (const file of ilinkFiles) {
		if (!state.has(file)) dfs(file);
	}
	assert.deepEqual(cycles, [], `Expected zero import cycles under src/ilink/, found: ${cycles.join("; ")}`);

	// 2. Verify src/ilink/relay/ has zero imports from runtime.ts or docs.ts.
	const forbiddenDirectTargets = new Set(["src/ilink/runtime.ts", "src/ilink/docs.ts"]);
	for (const file of collectTsFiles(relayDir)) {
		for (const imp of parseModuleImports(file)) {
			if (imp.specifier.startsWith(".")) {
				const targetRel = toRepoRel(resolve(dirname(file), imp.specifier));
				assert.equal(
					forbiddenDirectTargets.has(targetRel),
					false,
					`${toRepoRel(file)} must not import ${targetRel}`,
				);
			}
			assert.notEqual(
				imp.specifier,
				"@earendil-works/pi-durable",
				`${toRepoRel(file)} must not import @earendil-works/pi-durable`,
			);
		}
	}

	// 3. Trace transitive value imports from src/ilink/relay/main.ts.
	const relayEntry = join(relayDir, "main.ts");
	const visitedLocal = new Set<string>();
	const externalModules = new Set<string>();
	const queue: string[] = [relayEntry];
	while (queue.length > 0) {
		const current = queue.shift()!;
		if (visitedLocal.has(current)) continue;
		visitedLocal.add(current);
		for (const imp of parseModuleImports(current)) {
			if (imp.isTypeOnly) continue;
			if (imp.specifier.startsWith(".")) {
				queue.push(resolve(dirname(current), imp.specifier));
			} else {
				externalModules.add(imp.specifier);
			}
		}
	}
	const localModules = [...visitedLocal].map(toRepoRel).sort();
	assert.equal(localModules.includes("src/ilink/runtime.ts"), false);
	assert.equal(localModules.includes("src/ilink/docs.ts"), false);
	assert.equal(localModules.includes("src/ilink/turn-task.ts"), false);
	assert.equal(
		localModules.some((mod) => mod.startsWith("src/durable/")),
		false,
		`Relay runtime graph must not include src/durable/* modules: ${localModules.join(", ")}`,
	);
	assert.equal(externalModules.has("@earendil-works/pi-durable"), false);
	assert.equal(externalModules.has("@earendil-works/chord/context"), false);
	assert.deepEqual([...externalModules].sort(), ["node:crypto", "node:http"]);
});

test("handleIlinkDoRequest validates operation/method once and handles outbox error paths", async () => {
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender: new RecordingSender(),
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 2,
			turnTimeoutMs: 5_000,
			maxDeliveryAttempts: 1,
		},
		logger: silentLogger(),
	});
	try {
		const unknownRes = await handleIlinkDoRequest(new Request("https://ilink-do/unknown"), runtime);
		assert.equal(unknownRes.status, 404);
		assert.deepEqual(await unknownRes.json(), { error: "not found" });

		const wrongMethodRes = await handleIlinkDoRequest(
			new Request("https://ilink-do/state", { method: "POST" }),
			runtime,
		);
		assert.equal(wrongMethodRes.status, 404);
		assert.deepEqual(await wrongMethodRes.json(), { error: "not found" });

		const noOutboxPollRes = await handleIlinkDoRequest(
			ilinkDoRequest("outbox/poll", { method: "POST", body: JSON.stringify({ waitMs: 0 }) }),
			runtime,
		);
		assert.equal(noOutboxPollRes.status, 404);
		assert.deepEqual(await noOutboxPollRes.json(), {
			error: "this iLink account uses inbound relay push",
		});

		const noOutboxAckRes = await handleIlinkDoRequest(
			ilinkDoRequest("outbox/ack", { method: "POST", body: JSON.stringify({ id: "x" }) }),
			runtime,
		);
		assert.equal(noOutboxAckRes.status, 404);
		assert.deepEqual(await noOutboxAckRes.json(), {
			error: "this iLink account uses inbound relay push",
		});
	} finally {
		await runtime.shutdown();
	}

	const outbox = new OutboxBridge({ textTimeoutMs: 5_000, typingTimeoutMs: 2_000 });
	const outboundRuntime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender: new OutboundRelaySender(outbox),
		outbox,
		config: {
			modelSpec: "faux/faux-1",
			thinking: null,
			instructions: DEFAULT_ILINK_INSTRUCTIONS,
			allowedUsers: "*",
			maxTurns: 2,
			turnTimeoutMs: 5_000,
			maxDeliveryAttempts: 1,
		},
		logger: silentLogger(),
	});
	try {
		const missingIdRes = await handleIlinkDoRequest(
			ilinkDoRequest("outbox/ack", { method: "POST", body: JSON.stringify({}) }),
			outboundRuntime,
		);
		assert.equal(missingIdRes.status, 400);
		assert.deepEqual(await missingIdRes.json(), { error: "id is required" });

		const ignoredAckRes = await handleIlinkDoRequest(
			ilinkDoRequest("outbox/ack", { method: "POST", body: JSON.stringify({ id: "missing-item" }) }),
			outboundRuntime,
		);
		assert.equal(ignoredAckRes.status, 200);
		assert.deepEqual(await ignoredAckRes.json(), {
			ok: true,
			ignored: true,
			activeTurns: 0,
			nextWakeAt: null,
		});
	} finally {
		await outboundRuntime.shutdown();
	}
});

test("media GET streams immediately, PUT verifies incrementally, and IlinkWorkerClient.putMedia sends zero-copy Uint8Array", async () => {
	const secret = "streaming-media-secret";
	const now = 1_700_000_000_000;
	const payload = new Uint8Array([10, 20, 30, 40, 50, 60]);
	const stored = new Map<string, { body: ArrayBuffer; contentType: string }>();

	let sentBody: unknown;
	const mediaStore: IlinkMediaStore = {
		async put(key, data, contentType) {
			stored.set(key, { body: data.slice(0), contentType });
		},
		async get() {
			return null;
		},
	};

	const client = new IlinkWorkerClient({
		workerUrl: "https://worker.test",
		secret,
		account: "default",
		now: () => now,
		fetch: async (input, init) => {
			sentBody = init?.body;
			const url = new URL(typeof input === "string" ? input : input.toString());
			const headers = new Headers(init?.headers);
			// Stream the uploaded bytes in small chunks with content-length set.
			const bodyBytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
			headers.set("content-length", String(bodyBytes.byteLength));
			const chunked = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bodyBytes.subarray(0, 2));
					controller.enqueue(bodyBytes.subarray(2, 4));
					controller.enqueue(bodyBytes.subarray(4));
					controller.close();
				},
			});
			return routeIlinkRequest(
				new Request(url, {
					method: init?.method ?? "PUT",
					headers,
					body: chunked,
					duplex: "half",
				} as RequestInit),
				url,
				{
					secret,
					adminToken: undefined,
					now: () => now,
					media: mediaStore,
					forward: async () => new Response("unexpected", { status: 500 }),
				},
			);
		},
	});

	const putResult = await client.putMedia("stream-test.bin", payload, "application/octet-stream");
	assert.equal(sentBody, payload, "IlinkWorkerClient.putMedia must pass the caller Uint8Array without copying");
	assert.deepEqual(putResult, { ok: true, key: "default/stream-test.bin", size: payload.byteLength });
	assert.deepEqual(
		Array.from(new Uint8Array(stored.get("default/stream-test.bin")!.body)),
		Array.from(payload),
	);

	// Streaming GET: Response resolves before the second chunk is released.
	let releaseSecondChunk: (() => void) | null = null;
	const secondChunkGate = new Promise<void>((resolve) => {
		releaseSecondChunk = resolve;
	});
	const streamingMedia: IlinkMediaStore = {
		async put() {},
		async get(key) {
			if (key !== "default/stream-test.bin") return null;
			return {
				contentType: "application/octet-stream",
				size: 6,
				body: new ReadableStream<Uint8Array>({
					async start(controller) {
						controller.enqueue(new Uint8Array([10, 20, 30]));
						await secondChunkGate;
						controller.enqueue(new Uint8Array([40, 50, 60]));
						controller.close();
					},
				}),
			};
		},
	};
	const getPath = `${ILINK_ROUTE_PREFIX}default/media/stream-test.bin`;
	const getHeaders = await signedIlinkHeaders(secret, { method: "GET", path: getPath, body: "" }, now);
	const getResponse = await routeIlinkRequest(
		new Request(`https://worker.test${getPath}`, { method: "GET", headers: getHeaders }),
		new URL(`https://worker.test${getPath}`),
		{
			secret,
			adminToken: undefined,
			now: () => now,
			media: streamingMedia,
			forward: async () => new Response("unexpected", { status: 500 }),
		},
	);
	assert.equal(getResponse.status, 200);
	assert.equal(getResponse.headers.get("content-type"), "application/octet-stream");
	assert.equal(getResponse.headers.get("cache-control"), "private, max-age=3600");
	const reader = getResponse.body!.getReader();
	const first = await reader.read();
	assert.equal(first.done, false);
	assert.deepEqual(Array.from(first.value!), [10, 20, 30]);
	releaseSecondChunk!();
	const second = await reader.read();
	assert.equal(second.done, false);
	assert.deepEqual(Array.from(second.value!), [40, 50, 60]);
	const end = await reader.read();
	assert.equal(end.done, true);
});

test("buildUserInput skips oversized streaming images before reading bytes and cancels their streams", async () => {
	let oversizedPulled = 0;
	let oversizedCancelled = false;
	let unknownSizePulled = 0;
	let unknownSizeCancelled = false;

	const mediaStore: IlinkMediaStore = {
		async put() {},
		async get(key) {
			if (key === "small.png") {
				const bytes = Buffer.from("small-stream-image");
				return {
					contentType: "image/png",
					size: bytes.byteLength,
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(bytes.subarray(0, 6));
							controller.enqueue(bytes.subarray(6));
							controller.close();
						},
					}),
				};
			}
			if (key === "too-big-known.png") {
				return {
					contentType: "image/png",
					size: 4 * 1024 * 1024 + 1,
					body: new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								oversizedPulled += 1024;
								controller.enqueue(new Uint8Array(1024));
							},
							cancel() {
								oversizedCancelled = true;
							},
						},
						{ highWaterMark: 0 },
					),
				};
			}
			if (key === "too-big-unknown.png") {
				return {
					contentType: "image/png",
					body: new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								const chunk = 512 * 1024;
								unknownSizePulled += chunk;
								controller.enqueue(new Uint8Array(chunk));
							},
							cancel() {
								unknownSizeCancelled = true;
							},
						},
						{ highWaterMark: 0 },
					),
				};
			}
			return null;
		},
	};

	const result = await buildUserInput(
		{ media: mediaStore, logger: silentLogger() },
		{
			text: "check streaming images",
			media: [
				{ key: "too-big-known.png", kind: "image", fileName: null, contentType: "image/png", size: 0 },
				{ key: "too-big-unknown.png", kind: "image", fileName: null, contentType: "image/png", size: 0 },
				{ key: "small.png", kind: "image", fileName: null, contentType: "image/png", size: 18 },
			],
		},
		true,
	);

	assert.equal(oversizedPulled, 0, "must not pull bytes when reported size exceeds 4 MiB");
	assert.equal(oversizedCancelled, true, "must cancel stream when skipped by size");
	assert.equal(unknownSizeCancelled, true, "must cancel stream when streamed bytes exceed 4 MiB");
	assert.ok(unknownSizePulled <= 4 * 1024 * 1024 + 512 * 1024);
	assert(Array.isArray(result));
	const images = result.filter(
		(part): part is { type: "image"; data: string; mimeType: string } => part.type === "image",
	);
	assert.equal(images.length, 1);
	assert.equal(Buffer.from(images[0]!.data, "base64").toString("utf8"), "small-stream-image");
});

test("buildUserInput streams and decodes up to 4 R2 ReadableStream images concurrently while isolating errors and backfilling", async () => {
	const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
	const makeChunkedStream = (
		payload: string,
		chunkDelayMs: number,
		hooks: { onStart(): void; onEnd(): void },
	): ReadableStream<Uint8Array> => {
		const bytes = Buffer.from(payload);
		const mid = Math.ceil(bytes.byteLength / 2);
		const chunks = [bytes.subarray(0, mid), bytes.subarray(mid)];
		let index = 0;
		let active = false;
		return new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					if (!active) {
						active = true;
						hooks.onStart();
					}
					if (index >= chunks.length) {
						active = false;
						hooks.onEnd();
						controller.close();
						return;
					}
					await sleep(chunkDelayMs);
					controller.enqueue(chunks[index]!);
					index += 1;
				},
				cancel() {
					if (active) {
						active = false;
						hooks.onEnd();
					}
				},
			},
			{ highWaterMark: 0 },
		);
	};

	// Part A: 4 delayed chunked streams overlap concurrently (maxActiveReaders === 4) and preserve candidate order.
	const delaysA = new Map<string, number>([
		["stream-1", 40],
		["stream-2", 25],
		["stream-3", 15],
		["stream-4", 30],
	]);
	let activeReadersA = 0;
	let maxActiveReadersA = 0;
	const mediaA: IlinkMediaStore = {
		async put() {},
		async get(key) {
			await sleep(5);
			const delay = delaysA.get(key) ?? 15;
			return {
				contentType: "image/png",
				size: Buffer.byteLength(key),
				body: makeChunkedStream(key, delay, {
					onStart: () => {
						activeReadersA += 1;
						maxActiveReadersA = Math.max(maxActiveReadersA, activeReadersA);
					},
					onEnd: () => {
						activeReadersA -= 1;
					},
				}),
			};
		},
	};

	const resultA = await buildUserInput(
		{ media: mediaA, logger: silentLogger() },
		{
			text: "concurrent streams",
			media: ["stream-1", "stream-2", "stream-3", "stream-4", "stream-5"].map((key) => ({
				key,
				kind: "image" as const,
				fileName: null,
				contentType: "image/png",
				size: Buffer.byteLength(key),
			})),
		},
		true,
	);

	assert.equal(maxActiveReadersA, 4, "all 4 R2 streams must drain concurrently");
	assert.equal(activeReadersA, 0);
	assert(Array.isArray(resultA));
	assert.deepEqual(
		resultA
			.filter((part): part is { type: "image"; data: string; mimeType: string } => part.type === "image")
			.map((part) => Buffer.from(part.data, "base64").toString("utf8")),
		["stream-1", "stream-2", "stream-3", "stream-4"],
	);

	// Part B: mid-stream error and oversized stream cancel cleanly without aborting siblings, and backfill fills slots.
	const warningsB: Array<{ message: string; fields?: Record<string, unknown> }> = [];
	const loggerB: Logger = {
		debug: () => {},
		info: () => {},
		warn: (message, fields) => {
			warningsB.push(fields ? { message, fields } : { message });
		},
		error: () => {},
		child: () => loggerB,
	};
	let oversizedCancelled = false;
	let activeReadersB = 0;
	let maxActiveReadersB = 0;
	const requestedB: string[] = [];

	const mediaB: IlinkMediaStore = {
		async put() {},
		async get(key) {
			requestedB.push(key);
			await sleep(5);
			if (key === "stream-err") {
				let pulled = false;
				return {
					contentType: "image/png",
					size: 64,
					body: new ReadableStream<Uint8Array>(
						{
							async pull(controller) {
								if (!pulled) {
									pulled = true;
									activeReadersB += 1;
									maxActiveReadersB = Math.max(maxActiveReadersB, activeReadersB);
									await sleep(10);
									controller.enqueue(Buffer.from("partial"));
									return;
								}
								await sleep(10);
								activeReadersB -= 1;
								controller.error(new Error("r2 stream reset"));
							},
						},
						{ highWaterMark: 0 },
					),
				};
			}
			if (key === "stream-oversized") {
				let active = false;
				return {
					contentType: "image/png",
					body: new ReadableStream<Uint8Array>(
						{
							async pull(controller) {
								if (!active) {
									active = true;
									activeReadersB += 1;
									maxActiveReadersB = Math.max(maxActiveReadersB, activeReadersB);
								}
								await sleep(5);
								controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
							},
							cancel() {
								oversizedCancelled = true;
								if (active) {
									active = false;
									activeReadersB -= 1;
								}
							},
						},
						{ highWaterMark: 0 },
					),
				};
			}
			return {
				contentType: "image/png",
				size: Buffer.byteLength(key),
				body: makeChunkedStream(key, 20, {
					onStart: () => {
						activeReadersB += 1;
						maxActiveReadersB = Math.max(maxActiveReadersB, activeReadersB);
					},
					onEnd: () => {
						activeReadersB -= 1;
					},
				}),
			};
		},
	};

	const resultB = await buildUserInput(
		{ media: mediaB, logger: loggerB },
		{
			text: "isolated stream failures with backfill",
			media: ["ok-1", "stream-err", "stream-oversized", "ok-2", "ok-3", "ok-4", "ok-5"].map((key) => ({
				key,
				kind: "image" as const,
				fileName: null,
				contentType: "image/png",
				size: 16,
			})),
		},
		true,
	);

	assert.equal(maxActiveReadersB, 4);
	assert.equal(activeReadersB, 0);
	assert.equal(oversizedCancelled, true, "oversized stream must be cancelled when exceeding 4 MiB");
	assert.deepEqual(requestedB, ["ok-1", "stream-err", "stream-oversized", "ok-2", "ok-3", "ok-4"]);
	assert.ok(
		warningsB.some(
			(w) =>
				w.message === "Could not read WeChat image from R2 for model input" &&
				w.fields?.key === "stream-err" &&
				String(w.fields?.error).includes("r2 stream reset"),
		),
	);
	assert(Array.isArray(resultB));
	assert.deepEqual(
		resultB
			.filter((part): part is { type: "image"; data: string; mimeType: string } => part.type === "image")
			.map((part) => Buffer.from(part.data, "base64").toString("utf8")),
		["ok-1", "ok-2", "ok-3", "ok-4"],
	);
});

