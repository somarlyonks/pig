import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness, MemoryStorage, createRegistry, type Harness as HarnessType, type Tx } from "@earendil-works/pi-durable";
import { admitIlinkUpdates } from "../src/ilink/admission.ts";
import {
	DEFAULT_MAX_BATCH_MESSAGES,
	DEFAULT_MAX_BATCH_TEXT_CHARS,
	DEFAULT_MEDIA_COALESCE_MS,
	MAX_BATCH_MEDIA,
	canAppendToBatch,
	computeCoalesceUntil,
	evaluateCoalesceTransition,
	formatTurnText,
	isAllowedPeer,
	isMediaOnlyMessage,
	normalizeCoalescePolicy,
} from "../src/ilink/coalesce.ts";
import {
	IlinkMessageDoc,
	IlinkPeerDoc,
	messageDocKey,
	type IlinkTurnMessage,
} from "../src/ilink/docs.ts";
import type { IlinkInboundMessage, IlinkMediaRef } from "../src/ilink/messages.ts";
import { createIlinkTurnTask } from "../src/ilink/turn-task.ts";
import type { Logger } from "../src/logger.ts";

function makeTurnMessage(
	overrides: Partial<IlinkTurnMessage> = {},
): IlinkTurnMessage {
	return {
		messageId: overrides.messageId ?? "m1",
		text: overrides.text ?? "hello",
		receivedAt: overrides.receivedAt ?? 1_000,
		...(overrides.media ? { media: overrides.media } : {}),
		...(overrides.mediaOnly ? { mediaOnly: true } : {}),
	};
}

function makeMediaRef(overrides: Partial<IlinkMediaRef> = {}): IlinkMediaRef {
	return {
		kind: overrides.kind ?? "image",
		key: overrides.key ?? "media/img-1.png",
		contentType: overrides.contentType ?? "image/png",
		size: overrides.size ?? 1234,
		fileName: overrides.fileName ?? null,
	};
}

test("normalizeCoalescePolicy applies defaults and clamps bounds", () => {
	assert.deepEqual(normalizeCoalescePolicy({}), {
		coalesceMs: 0,
		maxCoalesceMs: 0,
		mediaCoalesceMs: 0,
		maxMediaCoalesceMs: 0,
		maxBatchMessages: DEFAULT_MAX_BATCH_MESSAGES,
		maxBatchTextChars: DEFAULT_MAX_BATCH_TEXT_CHARS,
	});

	assert.deepEqual(
		normalizeCoalescePolicy({
			coalesceMs: -50,
			maxBatchMessages: 0,
			maxBatchTextChars: -10,
		}),
		{
			coalesceMs: 0,
			maxCoalesceMs: 0,
			mediaCoalesceMs: 0,
			maxMediaCoalesceMs: 0,
			maxBatchMessages: 1,
			maxBatchTextChars: 1,
		},
	);

	// Positive coalesceMs derives maxCoalesceMs, mediaCoalesceMs, and maxMediaCoalesceMs.
	assert.deepEqual(normalizeCoalescePolicy({ coalesceMs: 1_500 }), {
		coalesceMs: 1_500,
		maxCoalesceMs: 6_000,
		mediaCoalesceMs: DEFAULT_MEDIA_COALESCE_MS,
		maxMediaCoalesceMs: 20_000,
		maxBatchMessages: DEFAULT_MAX_BATCH_MESSAGES,
		maxBatchTextChars: DEFAULT_MAX_BATCH_TEXT_CHARS,
	});

	// Large coalesceMs caps default maxCoalesceMs at 15_000 (or coalesceMs if higher).
	assert.deepEqual(normalizeCoalescePolicy({ coalesceMs: 5_000 }), {
		coalesceMs: 5_000,
		maxCoalesceMs: 15_000,
		mediaCoalesceMs: DEFAULT_MEDIA_COALESCE_MS,
		maxMediaCoalesceMs: 20_000,
		maxBatchMessages: DEFAULT_MAX_BATCH_MESSAGES,
		maxBatchTextChars: DEFAULT_MAX_BATCH_TEXT_CHARS,
	});

	// Explicit overrides are respected and clamped to at least their base windows.
	assert.deepEqual(
		normalizeCoalescePolicy({
			coalesceMs: 2_000,
			maxCoalesceMs: 1_000,
			mediaCoalesceMs: 12_000,
			maxMediaCoalesceMs: 5_000,
			maxBatchMessages: 5,
			maxBatchTextChars: 4_000,
		}),
		{
			coalesceMs: 2_000,
			maxCoalesceMs: 2_000,
			mediaCoalesceMs: 12_000,
			maxMediaCoalesceMs: 12_000,
			maxBatchMessages: 5,
			maxBatchTextChars: 4_000,
		},
	);

	// Explicit mediaCoalesceMs=0 disables media-only delay while preserving maxCoalesceMs fallback.
	assert.deepEqual(
		normalizeCoalescePolicy({
			coalesceMs: 1_000,
			mediaCoalesceMs: 0,
		}),
		{
			coalesceMs: 1_000,
			maxCoalesceMs: 4_000,
			mediaCoalesceMs: 0,
			maxMediaCoalesceMs: 4_000,
			maxBatchMessages: DEFAULT_MAX_BATCH_MESSAGES,
			maxBatchTextChars: DEFAULT_MAX_BATCH_TEXT_CHARS,
		},
	);

	// Explicit mediaCoalesceMs > 0 works even when coalesceMs is 0.
	assert.deepEqual(normalizeCoalescePolicy({ mediaCoalesceMs: 18_000 }), {
		coalesceMs: 0,
		maxCoalesceMs: 0,
		mediaCoalesceMs: 18_000,
		maxMediaCoalesceMs: 30_000,
		maxBatchMessages: DEFAULT_MAX_BATCH_MESSAGES,
		maxBatchTextChars: DEFAULT_MAX_BATCH_TEXT_CHARS,
	});
});

test("isAllowedPeer checks wildcard, explicit list, and owner fallback", () => {
	assert.equal(isAllowedPeer("anyone@im.wechat", "*", null), true);
	assert.equal(isAllowedPeer("alice@im.wechat", ["alice@im.wechat"], null), true);
	assert.equal(isAllowedPeer("bob@im.wechat", ["alice@im.wechat"], "bob@im.wechat"), false);
	assert.equal(isAllowedPeer("owner@im.wechat", null, "owner@im.wechat"), true);
	assert.equal(isAllowedPeer("stranger@im.wechat", null, "owner@im.wechat"), false);
	assert.equal(isAllowedPeer("owner@im.wechat", [], "owner@im.wechat"), true);
	assert.equal(isAllowedPeer("stranger@im.wechat", null, null), false);
});

test("isMediaOnlyMessage detects bare image, file, and video messages", () => {
	assert.equal(isMediaOnlyMessage({ kinds: ["image"] }), true);
	assert.equal(isMediaOnlyMessage({ kinds: ["file"] }), true);
	assert.equal(isMediaOnlyMessage({ kinds: ["video"] }), true);
	assert.equal(isMediaOnlyMessage({ kinds: ["image", "file", "video"] }), true);

	assert.equal(isMediaOnlyMessage({ kinds: [] }), false);
	assert.equal(isMediaOnlyMessage({ kinds: ["text"] }), false);
	assert.equal(isMediaOnlyMessage({ kinds: ["voice"] }), false);
	assert.equal(isMediaOnlyMessage({ kinds: ["image", "text"] }), false);
	assert.equal(isMediaOnlyMessage({ kinds: ["video", "voice"] }), false);
});

test("canAppendToBatch enforces message count, text length, and media caps", () => {
	const m1 = makeTurnMessage({ text: "abcd" });
	const m2 = makeTurnMessage({ messageId: "m2", text: "efgh" });

	// Message count limit.
	assert.equal(canAppendToBatch([m1], m2, 2, 100), true);
	assert.equal(canAppendToBatch([m1, m2], makeTurnMessage({ messageId: "m3", text: "x" }), 2, 100), false);

	// Text length limit accounts for "+ 2" separator per existing message.
	// m1.text (4) + 2 + m2.text (4) = 10.
	assert.equal(canAppendToBatch([m1], m2, 10, 10), true);
	assert.equal(canAppendToBatch([m1], m2, 10, 9), false);

	// Media cap enforces MAX_BATCH_MEDIA across existing and next messages.
	const fullMedia = Array.from({ length: MAX_BATCH_MEDIA }, (_, i) =>
		makeMediaRef({ key: `media/${i}.png` }),
	);
	const oneMedia = [makeMediaRef({ key: "media/extra.png" })];
	assert.equal(
		canAppendToBatch(
			[makeTurnMessage({ text: "a", media: fullMedia.slice(0, MAX_BATCH_MEDIA - 1) })],
			makeTurnMessage({ messageId: "m2", text: "b", media: oneMedia }),
			10,
			100,
		),
		true,
	);
	assert.equal(
		canAppendToBatch(
			[makeTurnMessage({ text: "a", media: fullMedia })],
			makeTurnMessage({ messageId: "m2", text: "b", media: oneMedia }),
			10,
			100,
		),
		false,
	);
});

test("computeCoalesceUntil computes text, media-only, mixed, and capped deadlines", () => {
	const policy = normalizeCoalescePolicy({
		coalesceMs: 1_500,
		maxCoalesceMs: 4_000,
		mediaCoalesceMs: 8_000,
		maxMediaCoalesceMs: 15_000,
	});
	const textMsg = makeTurnMessage({ text: "hello" });
	const mediaMsg = makeTurnMessage({ messageId: "m2", text: "[图片]", mediaOnly: true });

	// Disabled policy returns null.
	const disabled = normalizeCoalescePolicy({});
	assert.equal(computeCoalesceUntil(disabled, [textMsg], 1_000, 1_000), null);
	assert.equal(computeCoalesceUntil(disabled, [mediaMsg], 1_000, 1_000), null);

	// Text-only uses coalesceMs and caps at firstAt + maxCoalesceMs.
	assert.equal(computeCoalesceUntil(policy, [textMsg], 1_000, 1_000), 2_500);
	assert.equal(computeCoalesceUntil(policy, [textMsg], 1_000, 4_000), 5_000);

	// All media-only uses mediaCoalesceMs and caps at firstAt + maxMediaCoalesceMs.
	assert.equal(computeCoalesceUntil(policy, [mediaMsg], 1_000, 1_000), 9_000);
	assert.equal(computeCoalesceUntil(policy, [mediaMsg, mediaMsg], 1_000, 10_000), 16_000);

	// Batch started with media-only then received text: shortens to coalesceMs window
	// while still allowing the maxMediaCoalesceMs cap.
	assert.equal(computeCoalesceUntil(policy, [mediaMsg, textMsg], 1_000, 7_000), 8_500);
	assert.equal(computeCoalesceUntil(policy, [mediaMsg, textMsg], 1_000, 15_500), 16_000);

	// Batch started with text then received media-only uses coalesceMs and maxCoalesceMs.
	assert.equal(computeCoalesceUntil(policy, [textMsg, mediaMsg], 1_000, 4_000), 5_000);

	// If coalesceMs=0 and mediaCoalesceMs>0, adding text seals immediately (null).
	const mediaOnlyPolicy = normalizeCoalescePolicy({ mediaCoalesceMs: 8_000 });
	assert.equal(computeCoalesceUntil(mediaOnlyPolicy, [mediaMsg], 1_000, 1_000), 9_000);
	assert.equal(computeCoalesceUntil(mediaOnlyPolicy, [mediaMsg, textMsg], 1_000, 2_000), null);
});

test("formatTurnText appends formatted media lines with public URL or r2_key fallback", () => {
	assert.equal(formatTurnText("plain", undefined, "https://cdn.example.com"), "plain");
	assert.equal(formatTurnText("plain", [], "https://cdn.example.com"), "plain");

	const media: IlinkMediaRef[] = [
		makeMediaRef({ kind: "image", key: "/a/b.png", size: 512 }),
		makeMediaRef({ kind: "file", key: "docs/report.pdf", size: 2048, fileName: "report.pdf" }),
	];

	assert.equal(
		formatTurnText("check this", media, "https://cdn.example.com///"),
		[
			"check this",
			"[附件 image: 512 bytes, https://cdn.example.com/a/b.png]",
			"[附件 file: report.pdf, 2048 bytes, https://cdn.example.com/docs/report.pdf]",
		].join("\n"),
	);

	assert.equal(
		formatTurnText("check this", media, null),
		[
			"check this",
			"[附件 image: 512 bytes, r2_key=/a/b.png]",
			"[附件 file: report.pdf, 2048 bytes, r2_key=docs/report.pdf]",
		].join("\n"),
	);
});

test("evaluateCoalesceTransition handles append, shorten-window wake, cap-seal wake, command-seal wake, and no-wake cases", () => {
	const policy = normalizeCoalescePolicy({
		coalesceMs: 1_500,
		maxCoalesceMs: 4_000,
		mediaCoalesceMs: 8_000,
		maxMediaCoalesceMs: 15_000,
		maxBatchMessages: 2,
		maxBatchTextChars: 100,
	});
	const text1 = makeTurnMessage({ messageId: "m1", text: "first" });
	const text2 = makeTurnMessage({ messageId: "m2", text: "second" });
	const text3 = makeTurnMessage({ messageId: "m3", text: "third" });
	const media1 = makeTurnMessage({ messageId: "img1", text: "[图片]", mediaOnly: true });
	const cmd = makeTurnMessage({ messageId: "cmd1", text: "/new" });

	// Append extending an existing sleep window does not wake the sleeping turn.
	assert.deepEqual(
		evaluateCoalesceTransition({
			policy,
			existingMessages: [text1],
			nextMessage: text2,
			isCommand: false,
			prevCoalesceUntil: 2_500,
			firstAdmittedAt: 1_000,
			nowMs: 2_000,
		}),
		{
			kind: "append",
			messages: [text1, text2],
			coalesceUntil: 3_500,
			shouldWake: false,
		},
	);

	// Append when no sleep was active does not wake.
	assert.deepEqual(
		evaluateCoalesceTransition({
			policy,
			existingMessages: [text1],
			nextMessage: text2,
			isCommand: false,
			prevCoalesceUntil: null,
			firstAdmittedAt: 1_000,
			nowMs: 2_000,
		}),
		{
			kind: "append",
			messages: [text1, text2],
			coalesceUntil: 3_500,
			shouldWake: false,
		},
	);

	// Shorten-window wake: media-only turn sleeping until 9_000 receives text at 2_000 -> shortens to 3_500 and wakes.
	assert.deepEqual(
		evaluateCoalesceTransition({
			policy,
			existingMessages: [media1],
			nextMessage: text2,
			isCommand: false,
			prevCoalesceUntil: 9_000,
			firstAdmittedAt: 1_000,
			nowMs: 2_000,
		}),
		{
			kind: "append",
			messages: [media1, text2],
			coalesceUntil: 3_500,
			shouldWake: true,
		},
	);

	// Append sealing a sleeping media-only turn when coalesceMs=0 clears coalesceUntil and wakes.
	const mediaOnlyPolicy = normalizeCoalescePolicy({ mediaCoalesceMs: 8_000 });
	assert.deepEqual(
		evaluateCoalesceTransition({
			policy: mediaOnlyPolicy,
			existingMessages: [media1],
			nextMessage: text2,
			isCommand: false,
			prevCoalesceUntil: 9_000,
			firstAdmittedAt: 1_000,
			nowMs: 2_000,
		}),
		{
			kind: "append",
			messages: [media1, text2],
			coalesceUntil: null,
			shouldWake: true,
		},
	);

	// Cap-seal wake: batch at maxBatchMessages seals and wakes a sleeping turn.
	assert.deepEqual(
		evaluateCoalesceTransition({
			policy,
			existingMessages: [text1, text2],
			nextMessage: text3,
			isCommand: false,
			prevCoalesceUntil: 3_500,
			firstAdmittedAt: 1_000,
			nowMs: 2_500,
		}),
		{
			kind: "seal",
			coalesceUntil: null,
			shouldWake: true,
		},
	);

	// Command-seal wake: command seals and wakes a sleeping turn.
	assert.deepEqual(
		evaluateCoalesceTransition({
			policy,
			existingMessages: [text1],
			nextMessage: cmd,
			isCommand: true,
			prevCoalesceUntil: 2_500,
			firstAdmittedAt: 1_000,
			nowMs: 1_500,
		}),
		{
			kind: "seal",
			coalesceUntil: null,
			shouldWake: true,
		},
	);

	// No-wake seal cases when the existing turn was not sleeping (prevCoalesceUntil === null).
	assert.deepEqual(
		evaluateCoalesceTransition({
			policy,
			existingMessages: [text1, text2],
			nextMessage: text3,
			isCommand: false,
			prevCoalesceUntil: null,
			firstAdmittedAt: 1_000,
			nowMs: 2_500,
		}),
		{
			kind: "seal",
			coalesceUntil: null,
			shouldWake: false,
		},
	);
	assert.deepEqual(
		evaluateCoalesceTransition({
			policy,
			existingMessages: [text1],
			nextMessage: cmd,
			isCommand: true,
			prevCoalesceUntil: null,
			firstAdmittedAt: 1_000,
			nowMs: 1_500,
		}),
		{
			kind: "seal",
			coalesceUntil: null,
			shouldWake: false,
		},
	);
});

test("admitIlinkUpdates loads each peer doc and message doc at most once per transaction and scopes caches per commit", async () => {
	const silentLogger: Logger = {
		debug() {},
		info() {},
		warn() {},
		error() {},
		child() {
			return silentLogger;
		},
	};
	const models = createModels();
	const registry = createRegistry();
	let openedHarness: HarnessType | null = null;
	const turnTask = createIlinkTurnTask({
		harness: () => {
			if (!openedHarness) throw new Error("harness not open");
			return openedHarness;
		},
		models,
		sender: {
			async sendText() {},
			async setTyping() {},
		},
		agent: {
			modelSpec: null,
			thinking: null,
			instructions: "",
			extensions: [],
			maxTurns: 1,
			timeoutMs: 5_000,
		},
		logger: silentLogger,
		maxAnswerAttempts: 1,
		maxDeliveryAttempts: 1,
		retryDelayMs: () => 10,
	});
	registry.install({ name: "pig.ilink", tasks: [turnTask] });

	const harness = await Harness.open(
		new MemoryStorage(),
		{ models, registry },
		BACKGROUND_CONTEXT,
	);
	openedHarness = harness;
	const root = await harness.root(BACKGROUND_CONTEXT);

	const peerDocCounts = new Map<string, number>();
	const messageDocCounts = new Map<string, number>();
	const originalCommit = harness.commit.bind(harness);
	const instrumentedHarness = Object.create(harness) as HarnessType;
	instrumentedHarness.commit = (async (fn: (tx: Tx) => Promise<unknown>, context: unknown) => {
		return originalCommit(async (tx) => {
			const wrappedTx = new Proxy(tx, {
				get(target, prop, receiver) {
					if (prop === "doc") {
						return (...args: unknown[]) => {
							const def = args[0];
							const key = args[1];
							if (def === IlinkPeerDoc && typeof key === "string") {
								peerDocCounts.set(key, (peerDocCounts.get(key) ?? 0) + 1);
							} else if (def === IlinkMessageDoc && typeof key === "string") {
								messageDocCounts.set(key, (messageDocCounts.get(key) ?? 0) + 1);
							}
							return (target.doc as (...a: unknown[]) => unknown)(...args);
						};
					}
					const value = Reflect.get(target, prop, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			return fn(wrappedTx);
		}, context as typeof BACKGROUND_CONTEXT);
	}) as HarnessType["commit"];

	const makeInbound = (
		messageId: string,
		fromUserId: string,
		text: string,
		createdAt: number,
	): IlinkInboundMessage => ({
		messageId,
		fromUserId,
		text,
		kinds: ["text"],
		contextToken: `ctx-${fromUserId}-${messageId}`,
		createdAt,
	});

	let clock = 10_000;
	const deps = {
		harness: instrumentedHarness,
		rootId: root.id,
		turnTask,
		allowedUsers: ["alice@im.wechat", "bob@im.wechat"],
		mediaPublicUrl: null,
		coalescePolicy: normalizeCoalescePolicy({
			coalesceMs: 1_000,
			maxCoalesceMs: 5_000,
			maxBatchMessages: 2,
		}),
		now: () => clock,
		logger: silentLogger,
	};

	try {
		const first = await admitIlinkUpdates(deps, {
			cursor: "",
			nextCursor: "c1",
			messages: [
				makeInbound("a1", "alice@im.wechat", "first", 1_000),
				makeInbound("a2", "alice@im.wechat", "second", 1_001),
				makeInbound("a3", "alice@im.wechat", "third", 1_002),
				makeInbound("a1", "alice@im.wechat", "duplicate-in-batch", 1_003),
				makeInbound("s1", "stranger@im.wechat", "blocked-1", 1_004),
				makeInbound("s2", "stranger@im.wechat", "blocked-2", 1_005),
				makeInbound("b1", "bob@im.wechat", "hello", 1_006),
			],
		});

		assert.deepEqual(first, {
			admitted: 4,
			duplicates: 1,
			ignored: 2,
			cursorAccepted: true,
			cursor: "c1",
		});

		// Each allowed peer doc is loaded at most once; disallowed peers are never loaded.
		assert.equal(peerDocCounts.get("alice@im.wechat"), 1);
		assert.equal(peerDocCounts.get("bob@im.wechat"), 1);
		assert.equal(peerDocCounts.get("stranger@im.wechat"), undefined);

		// Each unique message doc is loaded at most once across admission, dedupe, and task linking.
		for (const id of ["a1", "a2", "a3", "s1", "s2", "b1"]) {
			assert.equal(messageDocCounts.get(messageDocKey(id)), 1, `expected 1 load for ${id}`);
		}

		// Verify persisted peer and message state after Phase 3 commit.
		await originalCommit(async (tx) => {
			const alice = await tx.doc(IlinkPeerDoc, "alice@im.wechat", null);
			assert.equal(alice.turns, 2);
			assert.ok(alice.tailTaskId !== null);
			assert.equal(alice.pendingTaskId, alice.tailTaskId);
			assert.equal(alice.contextToken, "ctx-alice@im.wechat-a3");

			const m1 = await tx.doc(IlinkMessageDoc, messageDocKey("a1"), null);
			const m2 = await tx.doc(IlinkMessageDoc, messageDocKey("a2"), null);
			const m3 = await tx.doc(IlinkMessageDoc, messageDocKey("a3"), null);
			assert.ok(m1.taskId !== null);
			assert.equal(m1.taskId, m2.taskId);
			assert.equal(m3.taskId, alice.tailTaskId);
			assert.notEqual(m1.taskId, m3.taskId);
		}, BACKGROUND_CONTEXT);

		// Second commit uses a fresh AdmissionTxContext (no cross-transaction cache leakage)
		// and coalesces into alice's open pending turn.
		peerDocCounts.clear();
		messageDocCounts.clear();
		clock = 10_200;
		const second = await admitIlinkUpdates(deps, {
			cursor: "c1",
			nextCursor: "c2",
			messages: [makeInbound("a4", "alice@im.wechat", "fourth", 1_200)],
		});
		assert.equal(second.admitted, 1);
		assert.equal(peerDocCounts.get("alice@im.wechat"), 1);
		assert.equal(messageDocCounts.get(messageDocKey("a4")), 1);

		await originalCommit(async (tx) => {
			const alice = await tx.doc(IlinkPeerDoc, "alice@im.wechat", null);
			const m3 = await tx.doc(IlinkMessageDoc, messageDocKey("a3"), null);
			const m4 = await tx.doc(IlinkMessageDoc, messageDocKey("a4"), null);
			assert.equal(alice.turns, 2);
			assert.equal(m4.taskId, m3.taskId);
		}, BACKGROUND_CONTEXT);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});
