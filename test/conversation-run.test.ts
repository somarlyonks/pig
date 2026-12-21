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
