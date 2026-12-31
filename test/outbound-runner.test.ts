import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	RunnerBridge,
	RunnerCallQueueDoc,
	OutboundRunnerClient,
	takeNextCallForDispatch,
	type RunnerCall,
	type RunnerCallRecord,
} from "../src/durable/outbound-runner.ts";
import type { ReviewBriefRequest, WorkBriefRequest } from "../src/durable/runner-brief.ts";
import { createNoModels as noModels } from "./support/no-models.ts";

/** A stand-in for the Durable Object's storage slot. */
function slot() {
	let current: RunnerCall | null = null;
	let delivered = false;
	return {
		persist: async (call: RunnerCall) => {
			current = call;
			delivered = false;
		},
		clear: async () => {
			current = null;
			delivered = false;
		},
		claim: async () => {
			if (!current || delivered) return null;
			delivered = true;
			return current;
		},
		peek: () => current,
	};
}

function workBrief(briefId = "job-1:a1"): WorkBriefRequest {
	return {
		kind: "work",
		briefId,
		jobId: "job-1",
		repo: "acme/app",
		attempt: 1,
		remoteUrl: "https://example.invalid/acme/app.git",
		gitToken: "token",
		checkoutRef: "main",
		localBranch: "pig/1-work",
		defaultBranch: "main",
		target: "new",
		allowWorkflowChanges: false,
		commitAuthor: { name: "pig[bot]", email: "1+pig[bot]@users.noreply.github.com" },
		fallbackCommitTitle: "Do the thing",
		fallbackPrTitle: "Do the thing",
		maxTurns: 10,
		timeoutMs: 60_000,
		model: {
			provider: "faux",
			id: "faux-1",
			name: "Faux",
			api: "openai-completions",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1024,
			maxTokens: 256,
			thinking: null,
		},
		instructions: "Work.",
		prompt: "Do the thing",
	};
}

function reviewBrief(briefId = "job-2:a1"): ReviewBriefRequest {
	return {
		kind: "review",
		briefId,
		jobId: "job-2",
		repo: "acme/app",
		attempt: 1,
		remoteUrl: "https://example.invalid/acme/app.git",
		gitToken: "token",
		prNumber: 4,
		baseRef: "main",
		baseSha: "0".repeat(40),
		headRef: "feat",
		headSha: "1".repeat(40),
		title: "Review me",
		body: "",
		author: "alice",
		focus: null,
		inlineContext: null,
		changedFiles: [{ filename: "a.ts", status: "modified", additions: 1, deletions: 1 }],
		maxFindings: 10,
		maxTurns: 10,
		timeoutMs: 60_000,
		model: workBrief().model,
		instructions: "Review.",
		prompt: "Review the pull request",
	};
}

async function tick(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 5));
}

test("carries a brief to a polling runner and back", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000 });
	const runner = new OutboundRunnerClient(bridge);
	const brief = workBrief();

	const pending = runner.runBrief(brief);
	await tick();

	const call = await bridge.claimNextCall();
	assert.ok(call, "the runner should receive the call");
	assert.equal(call.operation, "run-brief");
	assert.equal((call.args as { briefId?: string }).briefId, "job-1:a1");
	assert.equal(await bridge.claimNextCall(), null, "the same call is never delivered twice");

	await bridge.complete(
		call.id,
		{ kind: "work", briefId: brief.briefId, status: "done", pushed: true },
		null,
	);
	assert.deepEqual(await pending, {
		kind: "work",
		briefId: "job-1:a1",
		status: "done",
		pushed: true,
	});
	assert.equal(store.peek(), null, "the slot is cleared once settled");
});

test("surfaces a runner error to the caller", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000 });
	const runner = new OutboundRunnerClient(bridge);

	const pending = runner.runBrief(reviewBrief());
	await tick();
	const call = await bridge.claimNextCall();
	assert.ok(call);
	assert.equal(call.operation, "run-brief");
	await bridge.complete(call.id, null, "git diff failed");
	await assert.rejects(pending, /git diff failed/);
});

test("cancels a brief through the same bridge", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000 });
	const runner = new OutboundRunnerClient(bridge);

	const pending = runner.cancelBrief("job-2:a1");
	await tick();
	const call = await bridge.claimNextCall();
	assert.ok(call);
	assert.equal(call.operation, "cancel-brief");
	assert.deepEqual(call.args, { briefId: "job-2:a1" });
	await bridge.complete(call.id, { ok: true }, null);
	assert.deepEqual(await pending, { ok: true });
});

test("cancels a running brief exactly once when the caller's signal aborts", async () => {
	const persisted: string[] = [];
	const calls: RunnerCall[] = [];
	const bridge = new RunnerBridge({
		now: () => 1_000,
		persist: async (call) => {
			persisted.push(call.operation);
			calls.push(call);
		},
		clear: async () => undefined,
		claim: async () => null,
	});
	const runner = new OutboundRunnerClient(bridge);
	const controller = new AbortController();

	// The call is persisted before it is ever dispatched, so no claim is needed here.
	const pending = runner.runBrief(workBrief(), controller.signal);
	pending.catch(() => {});
	await tick();
	controller.abort();
	await tick();
	await tick();

	assert.deepEqual(persisted, ["run-brief", "cancel-brief"]);
	await assert.rejects(pending, /was cancelled/);
	// Settle the queued cancellation so its wait does not outlive the assertion.
	for (const call of calls) await bridge.complete(call.id, { cancelled: true }, null);
});

test("times out when the runner never answers", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000, timeoutMs: 20 });
	await assert.rejects(
		bridge.call("run-brief", { briefId: "b" }, { timeoutMs: 20 }),
		/did not answer run-brief within/,
	);
	assert.equal(store.peek(), null);
});

test("ignores a completion for a call nobody is waiting on", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000 });
	assert.equal(await bridge.complete("missing", null, "late"), false);
	assert.equal(await bridge.complete("missing", null, null), false);
});

test("never dispatches a call the runner already received", async () => {
	const { takeNextCallForDispatch, staleQueuedCalls } = await import(
		"../src/durable/outbound-runner.ts"
	);
	const fresh: RunnerCallRecord = {
		callId: "c1",
		operation: "run-brief",
		args: { briefId: "job-1:a1" },
		createdAt: 1,
		deliveredAt: null,
	};
	assert.deepEqual(takeNextCallForDispatch({ calls: { c1: fresh } }), {
		id: "c1",
		operation: "run-brief",
		args: { briefId: "job-1:a1" },
	});

	// Once handed to the runner, its outcome is unknown until it answers. A brief
	// commits and pushes, so it must never be sent twice.
	const delivered: RunnerCallRecord = { ...fresh, deliveredAt: 2 };
	assert.equal(takeNextCallForDispatch({ calls: { c1: delivered } }), null);
	assert.deepEqual(staleQueuedCalls({ calls: { c1: delivered } }), [
		{ callId: "c1", operation: "run-brief", delivered: true },
	]);

	// Calls are picked oldest first, so a cancellation can wait behind a brief.
	const newer: RunnerCallRecord = { ...fresh, callId: "c2", operation: "cancel-brief", createdAt: 2 };
	assert.equal(
		takeNextCallForDispatch({ calls: { c1: delivered, c2: newer } })?.id,
		"c2",
	);
	assert.equal(
		takeNextCallForDispatch({ calls: { c2: newer, c1: fresh } })?.id,
		"c1",
	);
});

test("a call that cannot be persisted fails immediately", async () => {
	const bridge = new RunnerBridge({
		now: () => 1_000,
		persist: async () => {
			throw new Error("storage is unavailable");
		},
		clear: async () => undefined,
		claim: async () => null,
		timeoutMs: 60_000,
	});
	const started = Date.now();
	await assert.rejects(bridge.call("run-brief", { briefId: "b" }), /storage is unavailable/);
	// The 60s wait must not be what the caller waits for.
	assert.ok(Date.now() - started < 1_000);
	assert.equal(bridge.pending, 0);
});

test("notifies onCallPersisted immediately after persisting a call", async () => {
	const store = slot();
	let persistedNotifications = 0;
	const bridge = new RunnerBridge({
		...store,
		now: () => 1_000,
		onCallPersisted: () => {
			persistedNotifications += 1;
			void bridge.claimNextCall().then((call) => {
				if (call) return bridge.complete(call.id, { ok: true }, null);
			});
		},
	});
	const result = await bridge.call("run-brief", { briefId: "b" });
	assert.deepEqual(result, { ok: true });
	assert.equal(persistedNotifications, 1);
});

test("takeNextCallForDispatch detaches nested args from settled chord overlays without leaking secrets into SQLite", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-outbound-detach-"));
	const dbPath = join(dir, "runner-calls.sqlite");
	const prefix = "pig_";
	const harness = await Harness.open(
		await openNodeSqliteStorage(dbPath, { prefix }),
		{ models: noModels(), registry: createRegistry() },
		BACKGROUND_CONTEXT,
	);
	try {
		await harness.commit(async (tx) => {
			const doc = await tx.doc(RunnerCallQueueDoc);
			doc.calls["call-1"] = {
				callId: "call-1",
				operation: "run-brief",
				args: {
					briefId: "brief-1",
					gitToken: "",
					token: "",
					model: {
						provider: "faux",
						input: ["text", "image"],
						cost: { input: 1, output: 2 },
					},
					changedFiles: [{ filename: "a.ts", additions: 3 }],
				},
				createdAt: 1_000,
				deliveredAt: null,
			};
			return undefined;
		}, BACKGROUND_CONTEXT);

		const claimed = await harness.commit(async (tx) => {
			const doc = await tx.doc(RunnerCallQueueDoc);
			const call = takeNextCallForDispatch(doc);
			if (call && doc.calls[call.id]) {
				doc.calls[call.id]!.deliveredAt = 2_000;
			}
			return call;
		}, BACKGROUND_CONTEXT);

		assert.ok(claimed);
		assert.equal(claimed.id, "call-1");

		// Mutate top-level secret and nested containers after harness.commit has settled.
		claimed.args.gitToken = "ghs_ephemeral_secret";
		const changedFiles = claimed.args.changedFiles as Array<{ filename: string }>;
		changedFiles[0]!.filename = "b.ts";

		const serialized = JSON.stringify(claimed);
		assert.equal(serialized.includes("ghs_ephemeral_secret"), true);
		assert.equal(serialized.includes('"filename":"b.ts"'), true);

		// Neither the live snapshot nor SQLite storage may contain the injected secret or mutation.
		const snapshot = await harness.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
		assert.ok(snapshot);
		assert.equal(snapshot.calls["call-1"]?.deliveredAt, 2_000);
		assert.equal(JSON.stringify(snapshot).includes("ghs_ephemeral_secret"), false);
		assert.equal(JSON.stringify(snapshot).includes('"filename":"a.ts"'), true);

		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const rows = db
				.prepare(`SELECT content FROM ${prefix}document_revisions`)
				.all() as Array<{ content: string }>;
			for (const row of rows) {
				assert.equal(row.content.includes("ghs_ephemeral_secret"), false);
			}
		} finally {
			db.close();
		}
	} finally {
		await harness.close(BACKGROUND_CONTEXT).catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});
