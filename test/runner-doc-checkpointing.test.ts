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
import { RunnerBriefIndexDoc } from "../src/runner/brief-runtime.ts";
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
