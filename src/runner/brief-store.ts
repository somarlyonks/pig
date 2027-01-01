import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { parseReviewRecord, type ReviewResult } from "../agent/contract.ts";
import type { RunnerBriefRequest, RunnerBriefResult } from "../durable/runner-brief.ts";
import { asRecord } from "../json.ts";
import {
	RunnerBriefDoc,
	RunnerBriefIndexDoc,
	RunnerReviewSubmissionDoc,
} from "./docs.ts";

export const BRIEF_RETENTION_MS = 24 * 60 * 60_000;

export type BriefStoreTransaction = Parameters<
	NonNullable<Parameters<Harness["createConversation"]>[0]["init"]>
>[0];

export function cloneJson<T>(value: unknown): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

export class RunnerBriefStore {
	private readonly harness: Pick<Harness, "snapshot" | "commit">;
	private readonly retentionMs: number;

	constructor(
		harness: Pick<Harness, "snapshot" | "commit">,
		retentionMs = BRIEF_RETENTION_MS,
	) {
		this.harness = harness;
		this.retentionMs = retentionMs;
	}

	async getCompletedResult(briefId: string): Promise<RunnerBriefResult | null> {
		const persisted = await this.harness.snapshot(
			RunnerBriefDoc,
			briefId,
			BACKGROUND_CONTEXT,
		);
		if (persisted?.status === "completed" && persisted.result) {
			return cloneJson<RunnerBriefResult>(persisted.result);
		}
		return null;
	}

	async getConversationId(briefId: string): Promise<ConversationId | null> {
		const existingDoc = await this.harness.snapshot(
			RunnerBriefDoc,
			briefId,
			BACKGROUND_CONTEXT,
		);
		if (existingDoc?.conversationId !== null && existingDoc?.conversationId !== undefined) {
			return existingDoc.conversationId as ConversationId;
		}
		return null;
	}

	async recordPendingConversation(
		tx: BriefStoreTransaction,
		briefId: string,
		kind: RunnerBriefRequest["kind"],
		conversationId: ConversationId,
		now = Date.now(),
	): Promise<void> {
		const doc = await tx.doc(RunnerBriefDoc, briefId, null);
		doc.briefId = briefId;
		doc.kind = kind;
		doc.status = "pending";
		doc.conversationId = Number(conversationId);
		doc.updatedAt = now;
	}

	async pruneExpiredBriefs(now = Date.now()): Promise<number> {
		const index = await this.harness.snapshot(RunnerBriefIndexDoc, BACKGROUND_CONTEXT);
		const entries = index?.entries ?? {};
		const cutoff = now - this.retentionMs;
		const expired = Object.entries(entries)
			.filter(([, completedAt]) => typeof completedAt === "number" && completedAt < cutoff)
			.map(([briefId]) => briefId);
		if (expired.length === 0) return 0;

		await this.harness.commit(async (tx) => {
			const idxDoc = await tx.doc(RunnerBriefIndexDoc);
			const next = cloneJson<Record<string, number>>(idxDoc.entries ?? {});
			for (const briefId of expired) {
				delete next[briefId];
				const doc = await tx.doc(RunnerBriefDoc, briefId, null);
				doc.status = "pending";
				doc.conversationId = null;
				doc.result = null;
				doc.updatedAt = now;
			}
			idxDoc.entries = next;
			return undefined;
		}, BACKGROUND_CONTEXT);
		return expired.length;
	}

	async persistCompletedResult(
		brief: Pick<RunnerBriefRequest, "briefId" | "kind">,
		result: RunnerBriefResult,
		now = Date.now(),
	): Promise<void> {
		await this.harness.commit(async (tx) => {
			const doc = await tx.doc(RunnerBriefDoc, brief.briefId, null);
			doc.briefId = brief.briefId;
			doc.kind = brief.kind;
			doc.status = "completed";
			doc.result = cloneJson<JsonValue>(result);
			doc.updatedAt = now;
			const idxDoc = await tx.doc(RunnerBriefIndexDoc);
			const next = cloneJson<Record<string, number>>(idxDoc.entries ?? {});
			next[brief.briefId] = now;
			idxDoc.entries = next;
			return undefined;
		}, BACKGROUND_CONTEXT);
		await this.pruneExpiredBriefs(now).catch(() => undefined);
	}

	async readSubmittedReview(conversationId: ConversationId): Promise<ReviewResult | null> {
		const doc = await this.harness.snapshot(
			RunnerReviewSubmissionDoc,
			conversationId,
			BACKGROUND_CONTEXT,
		);
		return doc?.review ? parseReviewRecord(asRecord(doc.review)) : null;
	}
}
