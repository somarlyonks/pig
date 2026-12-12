import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { DispatchPlanInput } from "../src/dispatch/plan.ts";
import type { IlinkGitHubBridge } from "../src/ilink/github-tools.ts";
import {
	ILINK_ROUTE_PREFIX,
	handleIlinkDoRequest,
	ilinkDoRequest,
	routeIlinkRequest,
	type IlinkMediaStore,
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
	isAllowedPeer,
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
import { ILINK_HELP_TEXT } from "../src/ilink/turn-task.ts";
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
		await waitUntil(() => sentToWechat.length === 1);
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
