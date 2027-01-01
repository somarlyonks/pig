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
	RunnerCallQueueDoc,
	type RunnerCallRecord,
} from "../src/durable/outbound-runner.ts";
import { createDurableRunnerBridge } from "../src/cloudflare/runner-bridge.ts";
import { RunnerBriefIndexDoc } from "../src/runner/docs.ts";
import { createNoModels as noModels } from "./support/no-models.ts";

function inspectDocumentRevisions(
	dbPath: string,
	prefix: string,
	kind: string,
): { totalRows: number; baseRows: number; deltaRows: number } {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const row = db
			.prepare(
				`SELECT
					COUNT(*) AS total_rows,
					SUM(CASE WHEN r.kind = 'base' THEN 1 ELSE 0 END) AS base_rows,
					SUM(CASE WHEN r.kind = 'delta' THEN 1 ELSE 0 END) AS delta_rows
				FROM ${prefix}document_revisions r
				JOIN ${prefix}documents d ON d.id = r.document_id
				WHERE d.kind = ?`,
			)
			.get(kind) as
			| { total_rows: number; base_rows: number | null; delta_rows: number | null }
			| undefined;
		return {
			totalRows: Number(row?.total_rows ?? 0),
			baseRows: Number(row?.base_rows ?? 0),
			deltaRows: Number(row?.delta_rows ?? 0),
		};
	} finally {
		db.close();
	}
}

test("RunnerCallQueueDoc compacts SQLite document_revisions every 50 deltas and recovers exact state on cold reload", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-runner-call-checkpoint-"));
	const dbPath = join(dir, "runner-calls.sqlite");
	const prefix = "pig_";
	const registry = createRegistry();

	const harness = await Harness.open(
		await openNodeSqliteStorage(dbPath, { prefix }),
		{ models: noModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		// 25 persist -> claim -> clear cycles = 75 mutations (> 50 threshold).
		for (let i = 1; i <= 25; i += 1) {
			const callId = `call-${i}`;
			await harness.commit(async (tx) => {
				const doc = await tx.doc(RunnerCallQueueDoc);
				const current = JSON.parse(JSON.stringify(doc.calls ?? {})) as Record<
					string,
					RunnerCallRecord
				>;
				current[callId] = {
					callId,
					operation: "run-brief",
					args: { briefId: `brief-${i}`, payload: "x".repeat(512) },
					createdAt: 1_000 + i,
					deliveredAt: null,
				};
				doc.calls = current;
				return undefined;
			}, BACKGROUND_CONTEXT);

			await harness.commit(async (tx) => {
				const doc = await tx.doc(RunnerCallQueueDoc);
				const current = JSON.parse(JSON.stringify(doc.calls ?? {})) as Record<
					string,
					RunnerCallRecord
				>;
				const existing = current[callId];
				assert.ok(existing);
				current[callId] = {
					...existing,
					deliveredAt: 2_000 + i,
				};
				doc.calls = current;
				return undefined;
			}, BACKGROUND_CONTEXT);

			await harness.commit(async (tx) => {
				const doc = await tx.doc(RunnerCallQueueDoc);
				const current = JSON.parse(JSON.stringify(doc.calls ?? {})) as Record<
					string,
					RunnerCallRecord
				>;
				delete current[callId];
				doc.calls = current;
				return undefined;
			}, BACKGROUND_CONTEXT);
		}

		// Leave one active call in flight to verify exact state recovery after compaction.
		const activeCall: RunnerCallRecord = {
			callId: "call-active",
			operation: "run-brief",
			args: { briefId: "brief-active", attempt: 2 },
			createdAt: 9_999,
			deliveredAt: null,
		};
		await harness.commit(async (tx) => {
			const doc = await tx.doc(RunnerCallQueueDoc);
			doc.calls = { [activeCall.callId]: activeCall };
			return undefined;
		}, BACKGROUND_CONTEXT);

		await harness.close(BACKGROUND_CONTEXT);

		const stats = inspectDocumentRevisions(
			dbPath,
			prefix,
			RunnerCallQueueDoc.definition.kind,
		);
		assert.ok(
			stats.totalRows <= 51,
			`expected <= 51 document_revisions rows after compaction, got ${stats.totalRows}`,
		);
		assert.equal(stats.baseRows, 1, "expected a single compacted base revision");

		const reopened = await Harness.open(
			await openNodeSqliteStorage(dbPath, { prefix }),
			{ models: noModels(), registry },
			BACKGROUND_CONTEXT,
		);
		try {
			const snapshot = await reopened.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
			assert.deepEqual(snapshot, {
				calls: {
					[activeCall.callId]: activeCall,
				},
			});
		} finally {
			await reopened.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await harness.close(BACKGROUND_CONTEXT).catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});

test("RunnerBriefIndexDoc compacts SQLite document_revisions every 50 deltas and recovers exact state on cold reload", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-runner-brief-index-checkpoint-"));
	const dbPath = join(dir, "runner-state.sqlite");
	const prefix = "runner_";
	const registry = createRegistry();

	const harness = await Harness.open(
		await openNodeSqliteStorage(dbPath, { prefix }),
		{ models: noModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const expectedEntries: Record<string, number> = {};

		// 65 completed brief insertions + periodic pruning (> 50 threshold).
		for (let i = 1; i <= 65; i += 1) {
			const briefId = `brief-${i}`;
			const completedAt = 10_000 + i;
			expectedEntries[briefId] = completedAt;
			await harness.commit(async (tx) => {
				const idxDoc = await tx.doc(RunnerBriefIndexDoc);
				const next = JSON.parse(JSON.stringify(idxDoc.entries ?? {})) as Record<
					string,
					number
				>;
				next[briefId] = completedAt;
				idxDoc.entries = next;
				return undefined;
			}, BACKGROUND_CONTEXT);
		}

		// Simulate an expiration sweep removing the first 50 briefs.
		await harness.commit(async (tx) => {
			const idxDoc = await tx.doc(RunnerBriefIndexDoc);
			const next = JSON.parse(JSON.stringify(idxDoc.entries ?? {})) as Record<
				string,
				number
			>;
			for (let i = 1; i <= 50; i += 1) {
				delete next[`brief-${i}`];
				delete expectedEntries[`brief-${i}`];
			}
			idxDoc.entries = next;
			return undefined;
		}, BACKGROUND_CONTEXT);

		await harness.close(BACKGROUND_CONTEXT);

		const stats = inspectDocumentRevisions(
			dbPath,
			prefix,
			RunnerBriefIndexDoc.definition.kind,
		);
		assert.ok(
			stats.totalRows <= 51,
			`expected <= 51 document_revisions rows after compaction, got ${stats.totalRows}`,
		);
		assert.equal(stats.baseRows, 1, "expected a single compacted base revision");

		const reopened = await Harness.open(
			await openNodeSqliteStorage(dbPath, { prefix }),
			{ models: noModels(), registry },
			BACKGROUND_CONTEXT,
		);
		try {
			const snapshot = await reopened.snapshot(RunnerBriefIndexDoc, BACKGROUND_CONTEXT);
			assert.deepEqual(snapshot, { entries: expectedEntries });
		} finally {
			await reopened.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await harness.close(BACKGROUND_CONTEXT).catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});

function readRevisionsAfterSeq(
	dbPath: string,
	prefix: string,
	kind: string,
	afterSeq: number,
): Array<{ seq: number; kind: string; bytes: number }> {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const rows = db
			.prepare(
				`SELECT r.seq AS seq, r.kind AS kind, LENGTH(r.content) AS bytes
				FROM ${prefix}document_revisions r
				JOIN ${prefix}documents d ON d.id = r.document_id
				WHERE d.kind = ? AND r.seq > ?
				ORDER BY r.seq ASC`,
			)
			.all(kind, afterSeq) as Array<{ seq: number; kind: string; bytes: number }>;
		return rows.map((row) => ({
			seq: Number(row.seq),
			kind: String(row.kind),
			bytes: Number(row.bytes),
		}));
	} finally {
		db.close();
	}
}

test("createDurableRunnerBridge mutates RunnerCallQueueDoc in place with constant delta sizes, 50-delta compaction, and cold-reload recovery", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-runner-call-inplace-"));
	const dbPath = join(dir, "runner-calls.sqlite");
	const prefix = "pig_";
	const registry = createRegistry();

	const harness = await Harness.open(
		await openNodeSqliteStorage(dbPath, { prefix }),
		{ models: noModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		let nowMs = 1_000;
		let notifyPersisted = () => {};
		const bridge = createDurableRunnerBridge({
			getHarness: () => harness,
			now: () => {
				nowMs += 10;
				return nowMs;
			},
			onCallPersisted: () => notifyPersisted(),
		});

		const payload = "p".repeat(4 * 1024);
		const cleanupController = new AbortController();
		const preExistingPending: Array<Promise<unknown>> = [];
		const preExistingIds: string[] = [];

		// Seed 5 pre-existing delivered 4 KiB calls (~20 KiB total in doc.calls).
		for (let i = 1; i <= 5; i += 1) {
			let resolvePersisted!: () => void;
			const persisted = new Promise<void>((resolve) => {
				resolvePersisted = resolve;
			});
			notifyPersisted = resolvePersisted;
			const pending = bridge.call(
				"run-brief",
				{ briefId: `bg-${i}`, payload, gitToken: `ghs_bg_${i}` },
				{ timeoutMs: 60_000, signal: cleanupController.signal },
			);
			pending.catch(() => {});
			preExistingPending.push(pending);
			await persisted;
			const claimed = await bridge.claimNextCall();
			assert.ok(claimed);
			preExistingIds.push(claimed.id);
		}

		// Measure a single persist -> claim -> clear cycle with 5 pre-existing 4 KiB calls.
		const beforeCycle = readRevisionsAfterSeq(
			dbPath,
			prefix,
			RunnerCallQueueDoc.definition.kind,
			0,
		);
		const seqBeforeCycle = beforeCycle.at(-1)?.seq ?? 0;

		let resolveMeasuredPersist!: () => void;
		const measuredPersisted = new Promise<void>((resolve) => {
			resolveMeasuredPersist = resolve;
		});
		notifyPersisted = resolveMeasuredPersist;
		const measuredPending = bridge.call(
			"run-brief",
			{ briefId: "measured", payload, gitToken: "ghs_measured" },
			{ timeoutMs: 60_000 },
		);
		await measuredPersisted;
		const measuredClaimed = await bridge.claimNextCall();
		assert.ok(measuredClaimed);
		assert.equal(measuredClaimed.args.gitToken, "ghs_measured");
		assert.equal(await bridge.complete(measuredClaimed.id, { ok: true }, null), true);
		assert.deepEqual(await measuredPending, { ok: true });

		const cycleRevs = readRevisionsAfterSeq(
			dbPath,
			prefix,
			RunnerCallQueueDoc.definition.kind,
			seqBeforeCycle,
		);
		assert.equal(cycleRevs.length, 3, "expected 3 delta revisions for persist, claim, clear");
		const [persistRev, claimRev, clearRev] = cycleRevs;
		assert.equal(persistRev?.kind, "delta");
		assert.equal(claimRev?.kind, "delta");
		assert.equal(clearRev?.kind, "delta");
		// Single-key persist is ~4.2 KiB (would be > 24 KiB if the 5 pre-existing calls were cloned).
		assert.ok(
			persistRev.bytes < 8 * 1024,
			`expected single-key persist delta < 8 KiB, got ${persistRev.bytes}`,
		);
		// In-place deliveredAt update and key delete should be tiny constant-size deltas.
		assert.ok(
			claimRev.bytes < 256,
			`expected single-field claim delta < 256 bytes, got ${claimRev.bytes}`,
		);
		assert.ok(
			clearRev.bytes < 256,
			`expected single-key clear delta < 256 bytes, got ${clearRev.bytes}`,
		);

		// Run 20 more persist -> claim -> clear cycles (60 more mutations -> crosses 50-delta compaction).
		for (let i = 1; i <= 20; i += 1) {
			let resolvePersisted!: () => void;
			const persisted = new Promise<void>((resolve) => {
				resolvePersisted = resolve;
			});
			notifyPersisted = resolvePersisted;
			const pending = bridge.call(
				"run-brief",
				{ briefId: `cycle-${i}`, payload, gitToken: `ghs_cycle_${i}` },
				{ timeoutMs: 60_000 },
			);
			await persisted;
			const claimed = await bridge.claimNextCall();
			assert.ok(claimed);
			assert.equal(await bridge.complete(claimed.id, { i }, null), true);
			assert.deepEqual(await pending, { i });
		}

		// Leave one new undelivered call in flight to verify exact cold-reload recovery.
		let resolveActivePersisted!: () => void;
		const activePersisted = new Promise<void>((resolve) => {
			resolveActivePersisted = resolve;
		});
		notifyPersisted = resolveActivePersisted;
		const activePending = bridge.call(
			"run-brief",
			{
				briefId: "brief-active",
				gitToken: "ghs_active_secret",
				nested: { attempt: 2, flags: ["a", "b"] },
			},
			{ timeoutMs: 60_000, signal: cleanupController.signal },
		);
		activePending.catch(() => {});
		await activePersisted;

		const expectedSnapshot = await harness.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
		await harness.close(BACKGROUND_CONTEXT);
		cleanupController.abort();
		await Promise.allSettled([...preExistingPending, activePending]);

		const stats = inspectDocumentRevisions(
			dbPath,
			prefix,
			RunnerCallQueueDoc.definition.kind,
		);
		assert.ok(
			stats.totalRows <= 51,
			`expected <= 51 document_revisions rows after compaction, got ${stats.totalRows}`,
		);
		assert.equal(stats.baseRows, 1, "expected a single compacted base revision");

		const reopened = await Harness.open(
			await openNodeSqliteStorage(dbPath, { prefix }),
			{ models: noModels(), registry },
			BACKGROUND_CONTEXT,
		);
		try {
			const snapshot = await reopened.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
			assert.deepEqual(snapshot, expectedSnapshot);
			assert.ok(snapshot);
			assert.equal(Object.keys(snapshot.calls).length, preExistingIds.length + 1);
			for (const id of preExistingIds) {
				assert.notEqual(snapshot.calls[id]?.deliveredAt, null);
			}
			assert.equal(JSON.stringify(snapshot).includes("ghs_"), false);
		} finally {
			await reopened.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await harness.close(BACKGROUND_CONTEXT).catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createDurableRunnerBridge deep-detaches call.args on persist and normalizes undefined entries", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-runner-call-detach-"));
	const dbPath = join(dir, "runner-calls.sqlite");
	const prefix = "pig_";
	const registry = createRegistry();

	const harness = await Harness.open(
		await openNodeSqliteStorage(dbPath, { prefix }),
		{ models: noModels(), registry },
		BACKGROUND_CONTEXT,
	);
	const cleanupController = new AbortController();
	let pending: Promise<unknown> | null = null;
	try {
		let resolvePersisted!: () => void;
		const persisted = new Promise<void>((resolve) => {
			resolvePersisted = resolve;
		});
		const bridge = createDurableRunnerBridge({
			getHarness: () => harness,
			now: () => 5_000,
			onCallPersisted: () => resolvePersisted(),
		});

		const nestedObject: Record<string, unknown> = {
			ref: "main",
			optionalNested: undefined,
		};
		const nestedArray: unknown[] = ["a.ts", undefined, { filename: "b.ts", note: undefined }];
		const callerArgs: Record<string, unknown> = {
			briefId: "brief-detach",
			gitToken: "ghs_secret_token",
			optionalTopLevel: undefined,
			nestedObject,
			nestedArray,
		};

		pending = bridge.call("run-brief", callerArgs, {
			timeoutMs: 60_000,
			signal: cleanupController.signal,
		});
		pending.catch(() => {});
		await persisted;

		// Mutate caller-owned nested containers after persist completes.
		nestedObject.ref = "mutated-branch";
		nestedArray.push("c.ts");
		(nestedArray[2] as { filename: string }).filename = "mutated.ts";

		const liveSnapshot = await harness.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
		assert.ok(liveSnapshot);
		const records = Object.values(liveSnapshot.calls);
		assert.equal(records.length, 1);
		const storedArgs = records[0]?.args as Record<string, unknown>;
		assert.equal("optionalTopLevel" in storedArgs, false);
		assert.deepEqual(storedArgs, {
			briefId: "brief-detach",
			gitToken: "",
			nestedObject: { ref: "main" },
			nestedArray: ["a.ts", null, { filename: "b.ts" }],
		});
		assert.equal(
			"optionalNested" in (storedArgs.nestedObject as Record<string, unknown>),
			false,
		);

		await harness.close(BACKGROUND_CONTEXT);
		cleanupController.abort();
		await Promise.allSettled([pending]);

		const reopened = await Harness.open(
			await openNodeSqliteStorage(dbPath, { prefix }),
			{ models: noModels(), registry },
			BACKGROUND_CONTEXT,
		);
		try {
			const coldSnapshot = await reopened.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
			assert.deepEqual(coldSnapshot, liveSnapshot);
		} finally {
			await reopened.close(BACKGROUND_CONTEXT);
		}
	} finally {
		cleanupController.abort();
		if (pending) await Promise.allSettled([pending]);
		await harness.close(BACKGROUND_CONTEXT).catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});
