import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { harnessSettings } from "../src/durable/harness-policy.ts";
import { reviewBriefResult, workBriefResult } from "../src/durable/runner-brief.ts";
import { BRIEF_RETENTION_MS, cloneJson, RunnerBriefStore } from "../src/runner/brief-store.ts";
import { RunnerBriefDoc, RunnerBriefIndexDoc, RunnerReviewSubmissionDoc } from "../src/runner/docs.ts";

async function openTestHarness(): Promise<{ harness: Harness; model: { provider: string; modelId: string } }> {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry: createRegistry(),
			settings: harnessSettings({ streamTimeoutMs: 60_000 }),
			env: () => new NodeExecutionEnv({ cwd: process.cwd() }),
			now: () => Date.now(),
		},
		BACKGROUND_CONTEXT,
	);
	harness.resume();
	return { harness, model: { provider: model.provider, modelId: model.id } };
}

test("cloneJson deep-clones nested structures without sharing references", () => {
	const original = { a: 1, nested: { list: ["x", "y"] } };
	const cloned = cloneJson<typeof original>(original);
	assert.deepEqual(cloned, original);
	cloned.nested.list.push("z");
	assert.deepEqual(original.nested.list, ["x", "y"]);
});

test("RunnerBriefStore persists completed results and replays cloned results idempotently", async () => {
	const { harness } = await openTestHarness();
	try {
		const store = new RunnerBriefStore(harness);
		assert.equal(await store.getCompletedResult("brief-1"), null);

		const result = {
			...reviewBriefResult("brief-1"),
			finalText: "Looks good",
			review: {
				summary: "Clean change",
				verdict: "approve" as const,
				findings: [],
			},
		};
		const t0 = 1_700_000_000_000;
		await store.persistCompletedResult({ briefId: "brief-1", kind: "review" }, result, t0);

		const replay1 = await store.getCompletedResult("brief-1");
		assert.deepEqual(replay1, result);
		assert.ok(replay1 && replay1.kind === "review");
		replay1.finalText = "mutated-by-caller";

		const replay2 = await store.getCompletedResult("brief-1");
		assert.equal(replay2?.finalText, "Looks good");

		const index = await harness.snapshot(RunnerBriefIndexDoc, BACKGROUND_CONTEXT);
		assert.equal(index?.entries["brief-1"], t0);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("RunnerBriefStore prunes expired briefs past TTL while keeping fresh briefs", async () => {
	const { harness } = await openTestHarness();
	try {
		const store = new RunnerBriefStore(harness, BRIEF_RETENTION_MS);
		const t0 = 1_700_000_000_000;
		const oldResult = workBriefResult("brief-old", "abc123");
		const freshResult = workBriefResult("brief-fresh", "def456");

		await store.persistCompletedResult({ briefId: "brief-old", kind: "work" }, oldResult, t0);
		await store.persistCompletedResult(
			{ briefId: "brief-fresh", kind: "work" },
			freshResult,
			t0 + 10_000,
		);

		// At exact retention boundary (t0 + BRIEF_RETENTION_MS), neither is strictly < cutoff.
		assert.equal(await store.pruneExpiredBriefs(t0 + BRIEF_RETENTION_MS), 0);
		assert.ok(await store.getCompletedResult("brief-old"));
		assert.ok(await store.getCompletedResult("brief-fresh"));

		// One millisecond past TTL for brief-old, only brief-old is pruned.
		assert.equal(await store.pruneExpiredBriefs(t0 + BRIEF_RETENTION_MS + 1), 1);
		assert.equal(await store.getCompletedResult("brief-old"), null);
		assert.deepEqual(await store.getCompletedResult("brief-fresh"), freshResult);

		const oldDoc = await harness.snapshot(RunnerBriefDoc, "brief-old", BACKGROUND_CONTEXT);
		assert.equal(oldDoc?.status, "pending");
		assert.equal(oldDoc?.conversationId, null);
		assert.equal(oldDoc?.result, null);

		const index = await harness.snapshot(RunnerBriefIndexDoc, BACKGROUND_CONTEXT);
		assert.equal(index?.entries["brief-old"], undefined);
		assert.equal(index?.entries["brief-fresh"], t0 + 10_000);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("RunnerBriefStore records pending conversation IDs and reads submitted reviews", async () => {
	const { harness, model } = await openTestHarness();
	try {
		const store = new RunnerBriefStore(harness);
		assert.equal(await store.getConversationId("brief-conv"), null);

		const conversation = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: { model, cwd: process.cwd(), instructions: "test" },
				init: async (tx, conversationId) => {
					await store.recordPendingConversation(tx, "brief-conv", "review", conversationId, 12345);
					const sub = await tx.doc(RunnerReviewSubmissionDoc, conversationId);
					sub.review = {
						summary: "Found one issue",
						verdict: "request_changes",
						findings: [
							{
								path: "src/index.ts",
								line: 10,
								side: "RIGHT",
								severity: "issue",
								body: "Null check missing",
							},
						],
					};
				},
			},
			BACKGROUND_CONTEXT,
		);

		assert.equal(await store.getConversationId("brief-conv"), conversation.id);
		const review = await store.readSubmittedReview(conversation.id);
		assert.deepEqual(review, {
			summary: "Found one issue",
			verdict: "request_changes",
			findings: [
				{
					path: "src/index.ts",
					line: 10,
					side: "RIGHT",
					severity: "issue",
					body: "Null check missing",
				},
			],
		});
		assert.equal(await store.readSubmittedReview(99 as ConversationId), null);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});
