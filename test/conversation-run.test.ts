import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createRegistry,
	Harness,
	MemoryStorage,
	type Conversation,
} from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
	fauxAssistantMessage,
	fauxProvider,
	type FauxProviderHandle,
} from "@earendil-works/pi-ai/providers/faux";
import {
	describeTurnFailure,
	readConversationText,
	runConversationTurn,
} from "../src/durable/conversation-run.ts";
import { assertBriefCompleted } from "../src/jobs/brief.ts";
import { PermanentJobError, TransientJobError } from "../src/jobs/errors.ts";

async function openConversation(
	respond: (faux: FauxProviderHandle) => void,
): Promise<{ conversation: Conversation; close: () => Promise<void> }> {
	const workspace = mkdtempSync(join(tmpdir(), "pig-turn-"));
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	respond(faux);
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry: createRegistry(),
			settings: { extensions: [] },
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspace }),
		},
		BACKGROUND_CONTEXT,
	);
	const conversation = await harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: {
				model: { provider: "faux", modelId: "faux-1" },
				cwd: workspace,
				extensions: [],
				instructions: "Answer the user.",
				maxTurns: 3,
			},
		},
		BACKGROUND_CONTEXT,
	);
	return {
		conversation,
		close: async () => {
			await harness.close(BACKGROUND_CONTEXT);
			rmSync(workspace, { recursive: true, force: true });
		},
	};
}

test("returns the assistant answer of a settled turn", async () => {
	const { conversation, close } = await openConversation((faux) =>
		faux.setResponses([fauxAssistantMessage("the durable answer")]),
	);
	try {
		const turn = await runConversationTurn({
			conversation,
			content: "Say something.",
			requestId: "turn:done",
			whenBusy: "reject",
			timeoutMs: 10_000,
			signal: new AbortController().signal,
			context: BACKGROUND_CONTEXT,
		});
		assert.equal(turn.kind, "done");
		assert.equal(turn.kind === "done" ? turn.finalText : "", "the durable answer");
		const text = await readConversationText(conversation, BACKGROUND_CONTEXT);
		assert.equal(text.finalText, "the durable answer");
	} finally {
		await close();
	}
});

test("reports a passed deadline as a timeout", async () => {
	const { conversation, close } = await openConversation((faux) =>
		faux.setResponses([
			() =>
				new Promise((resolve) => {
					// Resolved only by the turn's own abort, never on its own.
					setTimeout(() => resolve(fauxAssistantMessage("too late")), 400);
				}),
		]),
	);
	try {
		let timedOut = false;
		const turn = await runConversationTurn({
			conversation,
			content: "Think forever.",
			requestId: "turn:timeout",
			timeoutMs: 50,
			signal: new AbortController().signal,
			context: BACKGROUND_CONTEXT,
			onTimeout: () => {
				timedOut = true;
			},
		});
		assert.equal(turn.kind, "timeout");
		assert.equal(timedOut, true);
	} finally {
		await close();
	}
});

test("reports a cancelled turn as aborted", async () => {
	const { conversation, close } = await openConversation((faux) =>
		faux.setResponses([
			() =>
				new Promise((resolve) => {
					setTimeout(() => resolve(fauxAssistantMessage("too late")), 400);
				}),
		]),
	);
	const controller = new AbortController();
	try {
		const pending = runConversationTurn({
			conversation,
			content: "Think forever.",
			requestId: "turn:abort",
			timeoutMs: 10_000,
			signal: controller.signal,
			context: BACKGROUND_CONTEXT,
		});
		setTimeout(() => controller.abort(), 20);
		assert.equal((await pending).kind, "aborted");
	} finally {
		await close();
	}
});

test("describes every failed turn as a job failure", () => {
	const labels = { who: "Pi", what: "this brief" };

	const aborted = describeTurnFailure({ kind: "aborted" }, labels);
	assert.equal(aborted.status, "aborted");
	assert.equal(aborted.retryable, false);

	const timeout = describeTurnFailure({ kind: "timeout" }, labels);
	assert.equal(timeout.status, "timeout");
	assert.equal(timeout.error, "Pi timed out while working on this brief.");

	const broken = describeTurnFailure({ kind: "error", error: new Error("socket closed") }, labels);
	assert.equal(broken.status, "failed");
	assert.equal(broken.retryable, true);
	assert.match(broken.error, /socket closed/);

	const cutOff = describeTurnFailure(
		{
			kind: "unanswered",
			settled: { status: "unanswered", reason: "model_error" } as never,
			reason: "model_error",
			detail: "upstream 500",
		},
		labels,
	);
	assert.equal(cutOff.status, "failed");
	assert.equal(cutOff.reason, "model_error");
	assert.equal(cutOff.retryable, true);
	assert.match(cutOff.error, /upstream 500/);

	const refused = describeTurnFailure(
		{
			kind: "unanswered",
			settled: { status: "unanswered", reason: "turn_limit" } as never,
			reason: "turn_limit",
		},
		labels,
	);
	assert.equal(refused.retryable, false);
});

test("throws the error a brief result stands for", () => {
	assert.doesNotThrow(() =>
		assertBriefCompleted({ status: "done", error: null, retryable: false }, "fallback"),
	);
	assert.throws(
		() => assertBriefCompleted({ status: "aborted", error: null, retryable: false }, "fallback"),
		/Could not finish|was cancelled/,
	);
	assert.throws(
		() => assertBriefCompleted({ status: "failed", error: null, retryable: true }, "fallback"),
		(error: unknown) => error instanceof TransientJobError && error.message === "fallback",
	);
	assert.throws(
		() => assertBriefCompleted({ status: "timeout", error: "took too long", retryable: false }, "fallback"),
		(error: unknown) => error instanceof PermanentJobError && error.message === "took too long",
	);
});

interface RecordedEntriesCall {
	query: Parameters<Conversation["entries"]>[0];
	limit: number;
	returnedIds: number[];
}

function spyConversationEntries(conversation: Conversation): {
	conversation: Conversation;
	calls: RecordedEntriesCall[];
} {
	const calls: RecordedEntriesCall[] = [];
	const wrapped = new Proxy(conversation, {
		get(target, prop, receiver) {
			if (prop === "entries") {
				return async (
					query: Parameters<Conversation["entries"]>[0],
					limit: Parameters<Conversation["entries"]>[1],
					cursor: Parameters<Conversation["entries"]>[2],
					context: Parameters<Conversation["entries"]>[3],
				) => {
					const page = await target.entries(query, limit, cursor, context);
					calls.push({
						query,
						limit,
						returnedIds: page.items.map((entry) => entry.id),
					});
					return page;
				};
			}
			const value: unknown = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { conversation: wrapped, calls };
}

test("bounds conversation.entries with minEntryId when sinceEntryId is set", async () => {
	const { conversation, close } = await openConversation((faux) =>
		faux.setResponses([
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("second reply"),
		]),
	);
	try {
		const first = await runConversationTurn({
			conversation,
			content: "Turn 1",
			requestId: "turn:bounded-1",
			timeoutMs: 10_000,
			signal: new AbortController().signal,
			context: BACKGROUND_CONTEXT,
		});
		assert.equal(first.kind, "done");

		const beforePage = await conversation.entries({}, 1, undefined, BACKGROUND_CONTEXT);
		const beforeEntryId = beforePage.items[0]?.id ?? 0;
		assert.ok(beforeEntryId > 0);

		const spy = spyConversationEntries(conversation);
		const second = await runConversationTurn({
			conversation: spy.conversation,
			content: "Turn 2",
			requestId: "turn:bounded-2",
			timeoutMs: 10_000,
			signal: new AbortController().signal,
			context: BACKGROUND_CONTEXT,
			limit: 100,
			sinceEntryId: beforeEntryId,
		});

		assert.equal(second.kind, "done");
		if (second.kind !== "done") return;
		assert.equal(second.finalText, "second reply");
		assert.equal(second.cacheMetrics.requests, 1);

		assert.equal(spy.calls.length, 1);
		assert.deepEqual(spy.calls[0]?.query, { minEntryId: beforeEntryId + 1 });
		assert.equal(spy.calls[0]?.limit, 100);
		assert.ok((spy.calls[0]?.returnedIds.length ?? 0) > 0);
		for (const id of spy.calls[0]?.returnedIds ?? []) {
			assert.ok(id > beforeEntryId, `expected entry ${id} > ${beforeEntryId}`);
		}
	} finally {
		await close();
	}
});

test("uses a 1-row fallback on idempotent requestId replay when settled.answer <= sinceEntryId", async () => {
	const { conversation, close } = await openConversation((faux) =>
		faux.setResponses([
			fauxAssistantMessage("original answer"),
			fauxAssistantMessage("later answer"),
		]),
	);
	try {
		const original = await runConversationTurn({
			conversation,
			content: "First prompt",
			requestId: "turn:idempotent-replay",
			timeoutMs: 10_000,
			signal: new AbortController().signal,
			context: BACKGROUND_CONTEXT,
		});
		assert.equal(original.kind, "done");
		if (original.kind !== "done") return;
		assert.equal(original.finalText, "original answer");
		assert.ok(original.settled.answer !== undefined);
		const originalAnswerId = original.settled.answer;

		const later = await runConversationTurn({
			conversation,
			content: "Second prompt",
			requestId: "turn:later",
			timeoutMs: 10_000,
			signal: new AbortController().signal,
			context: BACKGROUND_CONTEXT,
		});
		assert.equal(later.kind, "done");

		const beforePage = await conversation.entries({}, 1, undefined, BACKGROUND_CONTEXT);
		const sinceEntryId = beforePage.items[0]?.id ?? 0;
		assert.ok(originalAnswerId <= sinceEntryId);

		const spy = spyConversationEntries(conversation);
		const replay = await runConversationTurn({
			conversation: spy.conversation,
			content: "First prompt",
			requestId: "turn:idempotent-replay",
			timeoutMs: 10_000,
			signal: new AbortController().signal,
			context: BACKGROUND_CONTEXT,
			limit: 100,
			sinceEntryId,
		});

		assert.equal(replay.kind, "done");
		if (replay.kind !== "done") return;
		assert.equal(replay.finalText, "original answer");
		assert.deepEqual(replay.cacheMetrics, original.cacheMetrics);

		assert.equal(spy.calls.length, 2);
		assert.deepEqual(spy.calls[0]?.query, { minEntryId: sinceEntryId + 1 });
		assert.equal(spy.calls[0]?.limit, 100);
		assert.deepEqual(spy.calls[0]?.returnedIds, []);
		assert.deepEqual(spy.calls[1]?.query, {
			minEntryId: originalAnswerId,
			maxEntryId: originalAnswerId,
		});
		assert.equal(spy.calls[1]?.limit, 1);
		assert.deepEqual(spy.calls[1]?.returnedIds, [originalAnswerId]);
	} finally {
		await close();
	}
});

test("queries full conversation when sinceEntryId is omitted", async () => {
	const { conversation, close } = await openConversation((faux) =>
		faux.setResponses([
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("second reply"),
		]),
	);
	try {
		const first = await runConversationTurn({
			conversation,
			content: "Turn 1",
			requestId: "turn:full-1",
			timeoutMs: 10_000,
			signal: new AbortController().signal,
			context: BACKGROUND_CONTEXT,
		});
		assert.equal(first.kind, "done");

		const spy = spyConversationEntries(conversation);
		const second = await runConversationTurn({
			conversation: spy.conversation,
			content: "Turn 2",
			requestId: "turn:full-2",
			timeoutMs: 10_000,
			signal: new AbortController().signal,
			context: BACKGROUND_CONTEXT,
		});

		assert.equal(second.kind, "done");
		if (second.kind !== "done") return;
		assert.equal(second.finalText, "second reply");
		assert.equal(second.cacheMetrics.requests, 2);

		assert.equal(spy.calls.length, 1);
		assert.deepEqual(spy.calls[0]?.query, {});
		assert.equal(spy.calls[0]?.limit, 200);
	} finally {
		await close();
	}
});
