import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import type { IlinkRelayState } from "../src/ilink/contracts.ts";
import type { IlinkInboundMessage } from "../src/ilink/messages.ts";
import { IlinkItemType, type IlinkRawMessage } from "../src/ilink/protocol.ts";
import {
	MAX_RELAY_HTTP_BODY_BYTES,
	RelayHttpError,
	createRelayRequestHandler,
	startRelayHttpServer,
} from "../src/ilink/relay/http-server.ts";
import {
	bridgeInboundMedia,
	normalizeMediaConcurrency,
	runWithConcurrency,
} from "../src/ilink/relay/media-bridge.ts";
import { encryptIlinkMedia } from "../src/ilink/relay/media-crypto.ts";
import { OutboxSignal } from "../src/ilink/relay/outbox-signal.ts";
import {
	IdleBackoff,
	nextExponentialBackoffMs,
	resolveRelayConfig,
	startRelay,
} from "../src/ilink/relay/relay.ts";
import {
	RelayDeliveryError,
	RelaySessionState,
	type RelayStatus,
} from "../src/ilink/relay/session-state.ts";
import type { IlinkWorkerClient } from "../src/ilink/relay/worker-client.ts";
import type { IlinkOutboxItem } from "../src/ilink/sender.ts";
import {
	ILINK_SIGNATURE_HEADER,
	ILINK_TIMESTAMP_HEADER,
	signedIlinkHeaders,
} from "../src/ilink/signing.ts";
import type { Logger } from "../src/logger.ts";

interface CapturedLogEntry {
	level: "debug" | "info" | "warn" | "error";
	msg: string;
	fields?: Record<string, unknown>;
}

function captureLogger(): { logger: Logger; entries: CapturedLogEntry[] } {
	const entries: CapturedLogEntry[] = [];
	const record =
		(level: CapturedLogEntry["level"]) => (msg: string, fields?: Record<string, unknown>) => {
			entries.push(fields ? { level, msg, fields } : { level, msg });
		};
	const logger: Logger = {
		debug: record("debug"),
		info: record("info"),
		warn: record("warn"),
		error: record("error"),
		child: () => logger,
	};
	return { logger, entries };
}

function deferred<T = void>(): {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
} {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function sampleState(overrides: Partial<IlinkRelayState> = {}): IlinkRelayState {
	return {
		status: "active",
		transport: "outbound",
		credentials: {
			botToken: "tok-1",
			baseUrl: "https://ilink.example.test",
			botId: "bot-1",
			ownerUserId: "owner@im.wechat",
		},
		cursor: "cur-1",
		allowedUsers: null,
		mediaEnabled: true,
		activeTurns: 0,
		nextWakeAt: null,
		...overrides,
	};
}

function defaultStatus(): RelayStatus {
	return {
		status: "active",
		transport: "inbound",
		polls: 3,
		batches: 1,
		outboxDelivered: 2,
		lastError: null,
	};
}

// ---------------------------------------------------------------------------
// Backoff helper
// ---------------------------------------------------------------------------

test("nextExponentialBackoffMs doubles from initial delay and caps at maxBackoffMs", () => {
	assert.equal(nextExponentialBackoffMs(0, 30_000), 1_000);
	assert.equal(nextExponentialBackoffMs(1_000, 30_000), 2_000);
	assert.equal(nextExponentialBackoffMs(2_000, 30_000), 4_000);
	assert.equal(nextExponentialBackoffMs(16_000, 30_000), 30_000);
	assert.equal(nextExponentialBackoffMs(30_000, 30_000), 30_000);
	assert.equal(nextExponentialBackoffMs(0, 250), 250);
	assert.equal(nextExponentialBackoffMs(0, 10_000, 500), 500);
	assert.equal(nextExponentialBackoffMs(-100, 5_000, 250), 250);
	assert.equal(nextExponentialBackoffMs(1_000, -10), 0);
});

test("resolveRelayConfig normalizes defaults, idleRefreshMs bounds, and stateRefreshMs", () => {
	const defaults = resolveRelayConfig({});
	assert.equal(typeof defaults.now, "function");
	assert.equal(defaults.idleRefreshMs, 30_000);
	assert.equal(defaults.maxIdleRefreshMs, 10 * 60_000);
	assert.equal(defaults.stateRefreshMs, null);
	assert.equal(defaults.outboxWaitMs, 20_000);
	assert.equal(defaults.minEmptyPollMs, 1_000);
	assert.equal(defaults.maxBackoffMs, 30_000);
	assert.equal(defaults.mediaConcurrency, 4);
	assert.equal(defaults.cdnBaseUrl, undefined);
	assert.equal(defaults.fetch, undefined);

	// Setting idleRefreshMs without maxIdleRefreshMs caps maxIdleRefreshMs to idleRefreshMs.
	const idleOnly = resolveRelayConfig({ idleRefreshMs: 500 });
	assert.equal(idleOnly.idleRefreshMs, 500);
	assert.equal(idleOnly.maxIdleRefreshMs, 500);

	// Explicit maxIdleRefreshMs overrides the derived cap.
	const idleWithMax = resolveRelayConfig({ idleRefreshMs: 500, maxIdleRefreshMs: 5_000 });
	assert.equal(idleWithMax.idleRefreshMs, 500);
	assert.equal(idleWithMax.maxIdleRefreshMs, 5_000);

	// Non-positive and null stateRefreshMs normalize to null; positive values are preserved.
	assert.equal(resolveRelayConfig({ stateRefreshMs: null }).stateRefreshMs, null);
	assert.equal(resolveRelayConfig({ stateRefreshMs: 0 }).stateRefreshMs, null);
	assert.equal(resolveRelayConfig({ stateRefreshMs: -50 }).stateRefreshMs, null);
	assert.equal(resolveRelayConfig({ stateRefreshMs: 250 }).stateRefreshMs, 250);

	const customNow = () => 123_456;
	const customFetch: typeof fetch = async () => new Response("ok");
	const custom = resolveRelayConfig({
		now: customNow,
		outboxWaitMs: 5_000,
		minEmptyPollMs: 0,
		maxBackoffMs: 1_500,
		mediaConcurrency: 0,
		cdnBaseUrl: "https://cdn.example.test",
		fetch: customFetch,
	});
	assert.equal(custom.now, customNow);
	assert.equal(custom.outboxWaitMs, 5_000);
	assert.equal(custom.minEmptyPollMs, 0);
	assert.equal(custom.maxBackoffMs, 1_500);
	assert.equal(custom.mediaConcurrency, 1);
	assert.equal(custom.cdnBaseUrl, "https://cdn.example.test");
	assert.equal(custom.fetch, customFetch);
});

test("IdleBackoff doubles up to maxMs and resets to initialMs", () => {
	const backoff = new IdleBackoff(100, 350);
	assert.equal(backoff.current(), 100);
	assert.equal(backoff.advance(), 200);
	assert.equal(backoff.current(), 200);
	assert.equal(backoff.advance(), 350);
	assert.equal(backoff.current(), 350);
	assert.equal(backoff.advance(), 350);
	backoff.reset();
	assert.equal(backoff.current(), 100);
});

// ---------------------------------------------------------------------------
// OutboxSignal
// ---------------------------------------------------------------------------

test("OutboxSignal wakes parked waiters on sync and ignores stale epoch updates", async () => {
	const controller = new AbortController();
	let nowMs = 10_000;
	const signal = new OutboxSignal({ signal: controller.signal, now: () => nowMs });

	assert.equal(signal.hasActiveTurns(), false);

	let woke = false;
	const waiting = signal.wait(null).then(() => {
		woke = true;
	});
	await Promise.resolve();
	assert.equal(woke, false);

	signal.sync(1, null, 0, { bumpEpoch: true });
	await waiting;
	assert.equal(woke, true);
	assert.equal(signal.hasActiveTurns(), true);

	// Capture epoch before newer work arrives concurrently.
	const staleSync = signal.captureSync();
	signal.sync(2, null, 0, { bumpEpoch: true });

	// A stale poll reporting 0 active turns or a delayed wake must be ignored.
	staleSync(0, null, 1);
	assert.equal(signal.hasActiveTurns(), true);
	staleSync(1, nowMs + 5_000, 1);
	assert.equal(await signal.waitUntilDue(), false);

	// A fresh capture at the current epoch applies normally.
	const currentSync = signal.captureSync();
	currentSync(1, nowMs + 5_000, 1);
	const waitDue = signal.waitUntilDue();
	// Waking early via sync resolves waitUntilDue immediately and returns true.
	signal.sync(1, nowMs - 1, 0, { bumpEpoch: true });
	assert.equal(await waitDue, true);

	// When nextWakeAt <= now, waitUntilDue clears it and returns false immediately.
	assert.equal(await signal.waitUntilDue(), false);
	assert.equal(await signal.waitUntilDue(), false);

	signal.clear();
	assert.equal(signal.hasActiveTurns(), false);

	// Aborting resolves parked waiters.
	const abortWait = signal.wait(null);
	controller.abort();
	await abortWait;
});

// ---------------------------------------------------------------------------
// Media bridging & concurrency
// ---------------------------------------------------------------------------

test("runWithConcurrency enforces concurrency limit deterministically", async () => {
	assert.equal(normalizeMediaConcurrency(undefined), 4);
	assert.equal(normalizeMediaConcurrency(0), 1);
	assert.equal(normalizeMediaConcurrency(2.9), 2);

	const gates = [deferred(), deferred(), deferred(), deferred()];
	let inFlight = 0;
	let maxInFlight = 0;
	const started: number[] = [];

	const run = runWithConcurrency([0, 1, 2, 3], 2, async (index) => {
		started.push(index);
		inFlight += 1;
		maxInFlight = Math.max(maxInFlight, inFlight);
		await gates[index]!.promise;
		inFlight -= 1;
	});

	await Promise.resolve();
	assert.deepEqual(started, [0, 1]);
	assert.equal(maxInFlight, 2);

	gates[0]!.resolve();
	await Promise.resolve();
	await Promise.resolve();
	assert.deepEqual(started, [0, 1, 2]);
	assert.equal(maxInFlight, 2);

	gates[1]!.resolve();
	gates[2]!.resolve();
	gates[3]!.resolve();
	await run;
	assert.deepEqual(started, [0, 1, 2, 3]);
	assert.equal(maxInFlight, 2);
});

test("bridgeInboundMedia decrypts, preserves attachment order, and tolerates item failures", async () => {
	const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
	const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
	const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
	const encPng = encryptIlinkMedia(pngBytes, key);
	const encJpeg = encryptIlinkMedia(jpegBytes, key);

	const firstGate = deferred();
	const secondStarted = deferred();

	const fakeFetch: typeof fetch = async (input) => {
		const url = String(input);
		if (url.includes("param-0")) {
			await firstGate.promise;
			return new Response(new Uint8Array(encPng), { status: 200 });
		}
		if (url.includes("param-1")) {
			return new Response("upstream error", { status: 500 });
		}
		if (url.includes("param-2")) {
			secondStarted.resolve();
			return new Response(new Uint8Array(encJpeg), { status: 200 });
		}
		return new Response("not found", { status: 404 });
	};

	const uploaded: Array<{ key: string; contentType: string; size: number }> = [];
	const { logger, entries } = captureLogger();

	const raw: IlinkRawMessage = {
		message_id: 42,
		from_user_id: "user@im.wechat",
		message_type: 1,
		item_list: [
			{
				type: IlinkItemType.image,
				image_item: {
					aeskey: key.toString("hex"),
					media: { encrypt_query_param: "param-0" },
				},
			},
			{
				type: IlinkItemType.image,
				image_item: {
					aeskey: key.toString("hex"),
					media: { encrypt_query_param: "param-1" },
				},
			},
			{
				type: IlinkItemType.image,
				image_item: {
					aeskey: key.toString("hex"),
					media: { encrypt_query_param: "param-2" },
				},
			},
		],
	};

	const message: IlinkInboundMessage = {
		messageId: "42",
		fromUserId: "user@im.wechat",
		contextToken: "ctx-1",
		text: "[image]",
		createdAt: 1_000,
		receivedAt: 1_000,
		kinds: ["image"],
	};

	const controller = new AbortController();
	const promise = bridgeInboundMedia([{ raw, message }], {
		putMedia: async (mediaKey, bytes, contentType) => {
			uploaded.push({ key: mediaKey, contentType, size: bytes.byteLength });
			return { ok: true, key: mediaKey, size: bytes.byteLength };
		},
		logger,
		signal: controller.signal,
		mediaConcurrency: 3,
		cdnBaseUrl: "https://cdn.example.test",
		fetch: fakeFetch,
	});

	// Wait until item 2 finishes while item 0 is still blocked, then release item 0.
	await secondStarted.promise;
	firstGate.resolve();
	await promise;

	// Item 0 (png) must appear before item 2 (jpeg) despite finishing later; item 1 failed and logged.
	assert.equal(message.media?.length, 2);
	assert.equal(message.media?.[0]?.contentType, "image/png");
	assert.equal(message.media?.[0]?.size, pngBytes.byteLength);
	assert.equal(message.media?.[1]?.contentType, "image/jpeg");
	assert.equal(message.media?.[1]?.size, jpegBytes.byteLength);
	assert.equal(uploaded.length, 2);
	assert(entries.some((entry) => entry.level === "warn" && entry.msg.includes("Could not bridge")));
});

// ---------------------------------------------------------------------------
// RelaySessionState & RelayDeliveryError
// ---------------------------------------------------------------------------

test("RelaySessionState coalesces refreshes, tracks cursors, and throws typed RelayDeliveryError", async () => {
	let nowMs = 100_000;
	let stateCalls = 0;
	const stateGate = deferred<IlinkRelayState>();
	const reportedStatuses: Array<{ status: string; reason: string | null }> = [];
	const activities: Array<{ activeTurns: number | undefined; nextWakeAt: number | null | undefined }> = [];
	let expiredNotifications = 0;
	const { logger } = captureLogger();

	let ilinkFetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
		new Response(JSON.stringify({ ret: 0, message_id: "msg-1" }), { status: 200 });

	const session = new RelaySessionState({
		worker: {
			state: () => {
				stateCalls += 1;
				return stateCalls === 1 ? stateGate.promise : Promise.resolve(sampleState());
			},
			postStatus: async (status, reason) => {
				reportedStatuses.push({ status, reason });
				return { ok: true };
			},
		},
		logger,
		now: () => nowMs,
		fetch: (input, init) => ilinkFetchHandler(String(input), init),
		onActivity: (activeTurns, nextWakeAt) => {
			activities.push({ activeTurns, nextWakeAt });
		},
		onSessionExpired: () => {
			expiredNotifications += 1;
		},
	});

	// Delivering before state is loaded throws RelayDeliveryError("not_active"), never RelayHttpError.
	await assert.rejects(
		() =>
			session.deliverOutboxItem({
				id: "1",
				kind: "text",
				delivery: { peerId: "u1", contextToken: "ctx", text: "hi", clientId: "c1" },
			}),
		(error: unknown) => {
			assert(error instanceof RelayDeliveryError);
			assert(!(error instanceof RelayHttpError));
			assert.equal(error.reason, "not_active");
			return true;
		},
	);

	// Concurrent refreshState calls coalesce into a single worker.state() call.
	const r1 = session.refreshState();
	const r2 = session.refreshState();
	assert.equal(stateCalls, 1);
	stateGate.resolve(sampleState({ cursor: "cur-1", activeTurns: 2 }));
	const [s1, s2] = await Promise.all([r1, r2]);
	assert.equal(s1.cursor, "cur-1");
	assert.equal(s2.cursor, "cur-1");
	assert.equal(activities[0]?.activeTurns, 2);

	// Empty poll advances pollCursor in memory without mutating persistedCursor.
	session.advancePollCursor("cur-mem-2");
	assert.equal(session.currentPollCursor(), "cur-mem-2");
	assert.equal(session.currentPersistedCursor(), "cur-1");

	// Successful text delivery increments outboxDelivered.
	await session.deliverOutboxItem({
		id: "2",
		kind: "text",
		delivery: { peerId: "u1", contextToken: "ctx-1", text: "hello", clientId: "c2" },
	});
	assert.equal(session.statusSnapshot().outboxDelivered, 1);

	// Typing ticket is cached across calls within TTL and refetched after TTL expires.
	let configCalls = 0;
	let typingCalls = 0;
	ilinkFetchHandler = async (url) => {
		if (url.endsWith("/ilink/bot/getconfig")) {
			configCalls += 1;
			return new Response(JSON.stringify({ ret: 0, typing_ticket: `ticket-${configCalls}` }), {
				status: 200,
			});
		}
		if (url.endsWith("/ilink/bot/sendtyping")) {
			typingCalls += 1;
			return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
		}
		return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
	};
	await session.deliverOutboxItem({
		id: "t1",
		kind: "typing",
		update: { peerId: "u1", contextToken: "ctx-1", typing: true },
	});
	await session.deliverOutboxItem({
		id: "t2",
		kind: "typing",
		update: { peerId: "u1", contextToken: "ctx-1", typing: false },
	});
	assert.equal(configCalls, 1);
	assert.equal(typingCalls, 2);
	nowMs += 11 * 60_000;
	await session.deliverOutboxItem({
		id: "t3",
		kind: "typing",
		update: { peerId: "u1", contextToken: "ctx-1", typing: true },
	});
	assert.equal(configCalls, 2);

	// Upstream API error maps to RelayDeliveryError("upstream_failed").
	ilinkFetchHandler = async () =>
		new Response(JSON.stringify({ ret: -1, errcode: 500, errmsg: "upstream boom" }), {
			status: 200,
		});
	await assert.rejects(
		() =>
			session.deliverOutboxItem({
				id: "3",
				kind: "text",
				delivery: { peerId: "u1", contextToken: "ctx-1", text: "fail", clientId: "c3" },
			}),
		(error: unknown) => {
			assert(error instanceof RelayDeliveryError);
			assert.equal(error.reason, "upstream_failed");
			return true;
		},
	);

	// Session expiry (-14) marks session expired, reports status, and throws RelayDeliveryError("session_expired").
	ilinkFetchHandler = async () =>
		new Response(JSON.stringify({ ret: 0, errcode: -14, errmsg: "session expired" }), {
			status: 200,
		});
	await assert.rejects(
		() =>
			session.deliverOutboxItem({
				id: "4",
				kind: "text",
				delivery: { peerId: "u1", contextToken: "ctx-1", text: "exp", clientId: "c4" },
			}),
		(error: unknown) => {
			assert(error instanceof RelayDeliveryError);
			assert.equal(error.reason, "session_expired");
			return true;
		},
	);
	assert.equal(session.statusSnapshot().status, "expired");
	assert.equal(session.activeCredentials(), null);
	assert.equal(expiredNotifications, 1);
	assert.equal(reportedStatuses.length, 1);
	assert.equal(reportedStatuses[0]?.status, "expired");
});

test("startRelay applies server-advertised longPollMs even when worker.postUpdates throws", async (t) => {
	const observedTimeouts: number[] = [];
	const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		observedTimeouts.push(ms);
		return originalTimeout(ms);
	});

	let getUpdatesCalls = 0;
	const secondPollSeen = deferred<void>();
	const { logger } = captureLogger();

	const fakeFetch: typeof fetch = async (input) => {
		const url = String(input);
		if (url.endsWith("/ilink/bot/getupdates")) {
			getUpdatesCalls += 1;
			if (getUpdatesCalls === 1) {
				return new Response(
					JSON.stringify({
						ret: 0,
						get_updates_buf: "cur-2",
						longpolling_timeout_ms: 12_000,
						msgs: [
							{
								message_id: 1,
								from_user_id: "owner@im.wechat",
								message_type: 1,
								item_list: [{ type: IlinkItemType.text, text_item: { text: "hello" } }],
							},
						],
					}),
					{ status: 200 },
				);
			}
			secondPollSeen.resolve();
			return new Response(
				JSON.stringify({ ret: 0, get_updates_buf: "cur-2", longpolling_timeout_ms: 12_000, msgs: [] }),
				{ status: 200 },
			);
		}
		return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
	};

	const relay = await startRelay({
		port: null,
		secret: "relay-secret",
		logger,
		fetch: fakeFetch,
		maxBackoffMs: 1,
		minEmptyPollMs: 0,
		worker: {
			state: async () => sampleState({ mediaEnabled: false }),
			postUpdates: async () => {
				throw new Error("worker temporarily unreachable");
			},
			postStatus: async () => ({ ok: true }),
			putMedia: async () => ({ ok: true, key: "k", size: 0 }),
			pollOutbox: async () => ({ item: null, activeTurns: 0, nextWakeAt: null }),
			ackOutbox: async () => ({ ok: true, activeTurns: 0, nextWakeAt: null }),
		} as unknown as IlinkWorkerClient,
	});

	try {
		await secondPollSeen.promise;
	} finally {
		await relay.close();
	}

	// First getUpdates used DEFAULT_LONG_POLL_MS (35_000) + LONG_POLL_GRACE_MS (10_000) = 45_000;
	// second getUpdates must use the clamped 12_000 + 10_000 = 22_000 even though postUpdates threw.
	const pollTimeouts = observedTimeouts.filter((ms) => ms === 45_000 || ms === 22_000);
	assert.deepEqual(pollTimeouts.slice(0, 2), [45_000, 22_000]);
});

test("startRelay resets idle backoff on session expiry and re-polls state promptly", async () => {
	const { logger } = captureLogger();
	let stateCalls = 0;
	let expiredPosted = false;
	const stateRefreshedAfterExpiry = deferred<void>();

	const fakeFetch: typeof fetch = async (input) => {
		const url = String(input);
		if (url.endsWith("/ilink/bot/getupdates")) {
			return new Response(
				JSON.stringify({ ret: 0, errcode: -14, errmsg: "session expired" }),
				{ status: 200 },
			);
		}
		return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
	};

	const relay = await startRelay({
		port: null,
		secret: "relay-secret",
		logger,
		fetch: fakeFetch,
		idleRefreshMs: 10,
		maxIdleRefreshMs: 10_000,
		maxBackoffMs: 10,
		minEmptyPollMs: 0,
		worker: {
			state: async () => {
				stateCalls += 1;
				if (stateCalls === 1) {
					return sampleState({ mediaEnabled: false });
				}
				if (stateCalls >= 2 && expiredPosted) {
					stateRefreshedAfterExpiry.resolve();
				}
				return sampleState({ status: "expired", credentials: null, mediaEnabled: false });
			},
			postUpdates: async () => ({
				cursor: "cur-1",
				cursorAccepted: true,
				admitted: 0,
				activeTurns: 0,
				nextWakeAt: null,
			}),
			postStatus: async (status: string) => {
				if (status === "expired") {
					expiredPosted = true;
				}
				return { ok: true };
			},
			putMedia: async () => ({ ok: true, key: "k", size: 0 }),
			pollOutbox: async () => ({ item: null, activeTurns: 0, nextWakeAt: null }),
			ackOutbox: async () => ({ ok: true, activeTurns: 0, nextWakeAt: null }),
		} as unknown as IlinkWorkerClient,
	});

	try {
		await stateRefreshedAfterExpiry.promise;
		assert.equal(expiredPosted, true);
		assert.equal(relay.status().status, "expired");
	} finally {
		await relay.close();
	}
});

// ---------------------------------------------------------------------------
// Optional inbound HTTP server
// ---------------------------------------------------------------------------

test("relay HTTP handler rejects missing, malformed, and stale headers with 401 before reading body", async () => {
	const { logger } = captureLogger();
	const nowMs = 1_700_000_000_000;
	const handler = createRelayRequestHandler({
		secret: "relay-secret",
		logger,
		now: () => nowMs,
		status: defaultStatus,
		ensureStateLoaded: async () => {},
		deliverOutboxItem: async () => {
			assert.fail("deliverOutboxItem must not be called for rejected headers");
		},
	});

	const cases: Array<{ name: string; headers: Record<string, string> }> = [
		{ name: "missing headers", headers: {} },
		{
			name: "malformed timestamp",
			headers: {
				[ILINK_TIMESTAMP_HEADER]: "not-a-timestamp",
				[ILINK_SIGNATURE_HEADER]: `sha256=${"a".repeat(64)}`,
			},
		},
		{
			name: "malformed signature",
			headers: {
				[ILINK_TIMESTAMP_HEADER]: String(nowMs),
				[ILINK_SIGNATURE_HEADER]: "sha256=short",
			},
		},
		{
			name: "stale timestamp",
			headers: {
				[ILINK_TIMESTAMP_HEADER]: String(nowMs - 10 * 60_000),
				[ILINK_SIGNATURE_HEADER]: `sha256=${"a".repeat(64)}`,
			},
		},
	];

	for (const testCase of cases) {
		let bodyRead = false;
		// Stream that never ends; if readBody() were called, this test would hang and bodyRead would flip.
		const unendedBody = new Readable({
			read() {
				bodyRead = true;
			},
		});
		const fakeRequest = Object.assign(unendedBody, {
			method: "POST",
			url: "/send",
			headers: testCase.headers,
		}) as unknown as IncomingMessage;

		let responseStatus = 0;
		let responseBody = "";
		let headersSent = false;
		const fakeResponse = {
			get headersSent() {
				return headersSent;
			},
			writeHead(status: number) {
				responseStatus = status;
				headersSent = true;
				return this;
			},
			end(chunk?: string) {
				responseBody = chunk ?? "";
			},
		} as unknown as ServerResponse;

		await handler(fakeRequest, fakeResponse);
		assert.equal(responseStatus, 401, testCase.name);
		assert.equal(bodyRead, false, `${testCase.name}: request body must not be read`);
		assert.deepEqual(JSON.parse(responseBody), { error: "invalid signature" });
	}
});

test("startRelayHttpServer maps delivery errors, validates signed requests, and rejects oversized bodies", async () => {
	const { logger } = captureLogger();
	const secret = "relay-http-secret";
	const nowMs = 1_700_000_000_000;
	let deliveryImpl: (item: IlinkOutboxItem) => Promise<void> = async () => {};
	let stateError: Error | null = null;
	const delivered: IlinkOutboxItem[] = [];

	const server = await startRelayHttpServer({
		port: 0,
		host: "127.0.0.1",
		secret,
		logger,
		now: () => nowMs,
		status: defaultStatus,
		ensureStateLoaded: async () => {
			if (stateError) throw stateError;
		},
		deliverOutboxItem: async (item) => {
			delivered.push(item);
			await deliveryImpl(item);
		},
	});

	const baseUrl = `http://127.0.0.1:${server.port}`;

	try {
		// 1. /healthz
		const health = await fetch(`${baseUrl}/healthz`);
		assert.equal(health.status, 200);
		assert.deepEqual(await health.json(), { ok: true, ...defaultStatus() });

		// 2. 404 for unknown route
		const notFound = await fetch(`${baseUrl}/unknown`, { method: "POST" });
		assert.equal(notFound.status, 404);

		// 3. Oversized body with invalid headers returns 401 (not 413) because headers are checked first
		const oversizedBody = "x".repeat(MAX_RELAY_HTTP_BODY_BYTES + 1024);
		const invalidOversized = await fetch(`${baseUrl}/send`, {
			method: "POST",
			headers: {
				[ILINK_TIMESTAMP_HEADER]: String(nowMs - 10 * 60_000),
				[ILINK_SIGNATURE_HEADER]: `sha256=${"0".repeat(64)}`,
			},
			body: oversizedBody,
		});
		assert.equal(invalidOversized.status, 401);

		// 4. Oversized body with valid headers returns 413
		const validOversizedHeaders = await signedIlinkHeaders(
			secret,
			{ method: "POST", path: "/send", body: oversizedBody },
			nowMs,
		);
		const validOversized = await fetch(`${baseUrl}/send`, {
			method: "POST",
			headers: validOversizedHeaders,
			body: oversizedBody,
		});
		assert.equal(validOversized.status, 413);

		// 5. Valid signed /send delivers item and returns 200
		const sendBody = JSON.stringify({
			peerId: "peer@im.wechat",
			contextToken: "ctx-send",
			text: "hello world",
			clientId: "client-1",
		});
		const sendHeaders = await signedIlinkHeaders(
			secret,
			{ method: "POST", path: "/send", body: sendBody },
			nowMs,
		);
		const sendRes = await fetch(`${baseUrl}/send`, {
			method: "POST",
			headers: sendHeaders,
			body: sendBody,
		});
		assert.equal(sendRes.status, 200);
		assert.deepEqual(await sendRes.json(), { ok: true });
		assert.equal(delivered.length, 1);
		assert.equal(delivered[0]?.kind, "text");

		// 6. Valid signed /typing delivers typing item
		const typingBody = JSON.stringify({
			peerId: "peer@im.wechat",
			contextToken: "ctx-typing",
			typing: true,
		});
		const typingHeaders = await signedIlinkHeaders(
			secret,
			{ method: "POST", path: "/typing", body: typingBody },
			nowMs,
		);
		const typingRes = await fetch(`${baseUrl}/typing`, {
			method: "POST",
			headers: typingHeaders,
			body: typingBody,
		});
		assert.equal(typingRes.status, 200);
		assert.equal(delivered[1]?.kind, "typing");

		// 7. RelayDeliveryError reason mapping: not_active -> 503, session_expired -> 503, upstream_failed -> 502
		const reasonCases: Array<{
			reason: "not_active" | "session_expired" | "upstream_failed";
			expectedStatus: number;
		}> = [
			{ reason: "not_active", expectedStatus: 503 },
			{ reason: "session_expired", expectedStatus: 503 },
			{ reason: "upstream_failed", expectedStatus: 502 },
		];
		for (const { reason, expectedStatus } of reasonCases) {
			deliveryImpl = async () => {
				throw new RelayDeliveryError(reason, `failed: ${reason}`);
			};
			const res = await fetch(`${baseUrl}/send`, {
				method: "POST",
				headers: sendHeaders,
				body: sendBody,
			});
			assert.equal(res.status, expectedStatus, `expected ${expectedStatus} for ${reason}`);
			assert.deepEqual(await res.json(), { error: `failed: ${reason}` });
		}

		// 8. State load failure -> 503
		deliveryImpl = async () => {};
		stateError = new Error("DO unreachable");
		const stateRes = await fetch(`${baseUrl}/send`, {
			method: "POST",
			headers: sendHeaders,
			body: sendBody,
		});
		assert.equal(stateRes.status, 503);
		assert.match(((await stateRes.json()) as { error: string }).error, /DO unreachable/);
	} finally {
		await server.close();
	}
});
