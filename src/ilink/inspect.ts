import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, TaskId, TaskRecord } from "@earendil-works/pi-durable";
import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import type { Logger } from "../logger.ts";
import type {
	IlinkAccountStatus,
	IlinkAllowedUsers,
	IlinkCredentialsInput,
	IlinkOutboxActivity,
	IlinkRelayState,
} from "./contracts.ts";
import {
	ACCOUNT_DOC_KEY,
	IlinkAccountDoc,
	IlinkTurnDoc,
	IlinkTurnIndexDoc,
	MAX_ILINK_TURN_INDEX_ENTRIES,
	backfillIlinkTurnIndex,
	isTerminalTurnStatus,
	patchIlinkTurnIndex,
	turnDocKey,
	type IlinkTurnIndexEntry,
	type IlinkTurnStatus,
} from "./docs.ts";
import type { OutboxBridge } from "./sender.ts";
import {
	ILINK_TURN_TASK_NAME,
	buildIlinkTurnIndexEntry,
	type IlinkTurnInput,
} from "./turn-helpers.ts";

export interface IlinkTurnSummary {
	id: string;
	peerId: string;
	messageId: string;
	messageCount: number;
	text: string;
	status: IlinkTurnStatus;
	attempt: number;
	chunks: number;
	delivered: number;
	error: string | null;
	cacheMetrics?: PromptCacheMetrics | null;
	receivedAt: number;
	updatedAt: number;
}

export interface IlinkAccountSummary {
	status: IlinkAccountStatus;
	botId: string | null;
	ownerUserId: string | null;
	statusReason: string | null;
	cursorAt: number;
	credentialsAt: number;
}

export interface IlinkRelayStateDeps {
	harness: Harness;
	outbox: OutboxBridge | null;
	transport: "inbound" | "outbound";
	mediaEnabled: boolean;
	allowedUsers: IlinkAllowedUsers;
}

function accountSummary(value: {
	status: IlinkAccountStatus;
	botId: string | null;
	ownerUserId: string | null;
	statusReason: string | null;
	cursorAt: number;
	credentialsAt: number;
}): IlinkAccountSummary {
	return {
		status: value.status,
		botId: value.botId,
		ownerUserId: value.ownerUserId,
		statusReason: value.statusReason,
		cursorAt: value.cursorAt,
		credentialsAt: value.credentialsAt,
	};
}

function turnStatusFromRecord(record: TaskRecord<unknown, unknown, unknown>): IlinkTurnStatus | null {
	if (record.state.status !== "terminal") return null;
	switch (record.state.outcome.status) {
		case "completed":
			return "delivered";
		case "aborted":
			return "cancelled";
		default:
			return "failed";
	}
}

function toIlinkTurnSummary(entry: IlinkTurnIndexEntry): IlinkTurnSummary {
	const { cacheMetrics, ...rest } = entry;
	return cacheMetrics ? { ...rest, cacheMetrics } : rest;
}

function minTimestamp(current: number | null, candidate: number | undefined): number | null {
	if (candidate === undefined) return current;
	return current === null ? candidate : Math.min(current, candidate);
}

export async function getIlinkRelayState(deps: IlinkRelayStateDeps): Promise<IlinkRelayState> {
	const [account, activity] = await Promise.all([
		deps.harness.snapshot(IlinkAccountDoc, ACCOUNT_DOC_KEY, BACKGROUND_CONTEXT),
		getIlinkOutboxActivity(deps.harness, deps.outbox),
	]);
	const allowedUsers: IlinkAllowedUsers = Array.isArray(deps.allowedUsers)
		? [...deps.allowedUsers]
		: deps.allowedUsers;
	return {
		status: account?.status ?? "unconfigured",
		cursor: account?.cursor ?? "",
		transport: deps.transport,
		mediaEnabled: deps.mediaEnabled,
		allowedUsers,
		credentials:
			account?.botToken && account.baseUrl
				? {
						botToken: account.botToken,
						baseUrl: account.baseUrl,
						botId: account.botId,
						ownerUserId: account.ownerUserId,
					}
				: null,
		...activity,
	};
}

export async function setIlinkCredentials(
	harness: Harness,
	input: IlinkCredentialsInput,
	now: () => number,
	logger: Logger,
): Promise<IlinkAccountSummary> {
	const at = now();
	const summary = await harness.commit(async (tx) => {
		const account = await tx.doc(IlinkAccountDoc, ACCOUNT_DOC_KEY, null);
		account.botToken = input.botToken;
		account.baseUrl = input.baseUrl;
		account.botId = input.botId;
		account.ownerUserId = input.ownerUserId ?? account.ownerUserId;
		account.status = "active";
		account.statusReason = null;
		account.cursor = "";
		account.cursorAt = at;
		account.credentialsAt = at;
		account.updatedAt = at;
		return accountSummary(account);
	}, BACKGROUND_CONTEXT);
	logger.info("iLink credentials stored", { botId: summary.botId, owner: summary.ownerUserId });
	return summary;
}

export async function setIlinkStatus(
	harness: Harness,
	status: IlinkAccountStatus,
	reason: string | null,
	now: () => number,
	logger: Logger,
): Promise<IlinkAccountSummary> {
	const at = now();
	const summary = await harness.commit(async (tx) => {
		const account = await tx.doc(IlinkAccountDoc, ACCOUNT_DOC_KEY, null);
		account.status = status;
		account.statusReason = reason;
		account.updatedAt = at;
		return accountSummary(account);
	}, BACKGROUND_CONTEXT);
	logger.warn("iLink account status changed", { status, reason });
	return summary;
}

export async function getIlinkAccount(harness: Harness): Promise<IlinkAccountSummary> {
	const value = await harness.snapshot(IlinkAccountDoc, ACCOUNT_DOC_KEY, BACKGROUND_CONTEXT);
	return value
		? accountSummary(value)
		: {
				status: "unconfigured",
				botId: null,
				ownerUserId: null,
				statusReason: null,
				cursorAt: 0,
				credentialsAt: 0,
			};
}

export async function backfillIlinkTurns(harness: Harness): Promise<IlinkTurnIndexEntry[]> {
	const page = await harness.commit(
		(tx) =>
			tx.scanTasks(
				{ kind: ILINK_TURN_TASK_NAME, order: "descending" },
				MAX_ILINK_TURN_INDEX_ENTRIES,
			),
		BACKGROUND_CONTEXT,
	);
	const backfilled: IlinkTurnIndexEntry[] = [];
	for (const record of page.items) {
		const input = record.input as IlinkTurnInput;
		const doc = await harness.snapshot(IlinkTurnDoc, turnDocKey(record.id), BACKGROUND_CONTEXT);
		backfilled.push(
			buildIlinkTurnIndexEntry(
				record.id,
				input,
				doc,
				turnStatusFromRecord(record) ?? undefined,
			),
		);
	}
	return harness.commit((tx) => backfillIlinkTurnIndex(tx, backfilled), BACKGROUND_CONTEXT);
}

export async function listIlinkTurns(
	harness: Harness,
	limit: number,
): Promise<IlinkTurnSummary[]> {
	if (limit <= 0) return [];
	const index = await harness.snapshot(IlinkTurnIndexDoc, BACKGROUND_CONTEXT);
	if (!index || !index.initialized) {
		const entries = await backfillIlinkTurns(harness);
		return entries.slice(0, limit).map(toIlinkTurnSummary);
	}
	const slice = index.entries.slice(0, limit);
	const hasLiveEntries = slice.some((entry) => !isTerminalTurnStatus(entry.status));
	if (!hasLiveEntries) {
		return slice.map(toIlinkTurnSummary);
	}

	const inspection = await harness.inspect(BACKGROUND_CONTEXT);
	const liveIds = new Set<string>();
	for (const item of inspection.tasks) {
		if (item.record.kind === ILINK_TURN_TASK_NAME) {
			liveIds.add(String(item.record.id));
		}
	}

	const repairs: Array<{ taskId: number; status: IlinkTurnStatus }> = [];
	const turns: IlinkTurnSummary[] = [];
	for (const entry of slice) {
		if (isTerminalTurnStatus(entry.status) || liveIds.has(entry.id)) {
			turns.push(toIlinkTurnSummary(entry));
			continue;
		}
		const taskId = Number(entry.id);
		const record = await harness.getTask(taskId as TaskId, BACKGROUND_CONTEXT);
		const terminalStatus = record ? turnStatusFromRecord(record) : null;
		if (terminalStatus) {
			turns.push({ ...toIlinkTurnSummary(entry), status: terminalStatus });
			repairs.push({ taskId, status: terminalStatus });
		} else {
			turns.push(toIlinkTurnSummary(entry));
		}
	}

	if (repairs.length > 0) {
		await harness.commit(async (tx) => {
			for (const repair of repairs) {
				await patchIlinkTurnIndex(tx, repair.taskId, { status: repair.status });
			}
			return undefined;
		}, BACKGROUND_CONTEXT);
	}
	return turns;
}

export async function countActiveIlinkTurns(harness: Harness): Promise<number> {
	const inspection = await harness.inspect(BACKGROUND_CONTEXT);
	return inspection.tasks.filter((item) => item.record.kind === ILINK_TURN_TASK_NAME).length;
}

export async function getIlinkOutboxActivity(
	harness: Harness,
	outbox: OutboxBridge | null,
): Promise<IlinkOutboxActivity> {
	const queued = outbox?.pendingCount() ?? 0;
	const inspection = await harness.inspect(BACKGROUND_CONTEXT);
	let liveTurns = 0;
	let anyRunnable = false;
	let earliestSleep: number | null = null;
	for (const item of inspection.tasks) {
		if (item.record.kind !== ILINK_TURN_TASK_NAME) continue;
		if (item.state.kind === "blocked" || item.record.state.status === "terminal") continue;
		liveTurns += 1;
		if (item.state.kind === "sleeping") {
			earliestSleep = minTimestamp(earliestSleep, item.state.until);
		} else if (item.record.state.status === "sleeping" && !item.record.abortRequested) {
			earliestSleep = minTimestamp(earliestSleep, item.record.state.until);
		} else if (item.state.kind !== "waiting" && item.record.state.status !== "waiting") {
			anyRunnable = true;
		}
	}
	if (queued > 0) {
		return { activeTurns: Math.max(liveTurns, 1), nextWakeAt: null };
	}
	if (liveTurns === 0 || (!anyRunnable && earliestSleep === null)) {
		return { activeTurns: 0, nextWakeAt: null };
	}
	if (anyRunnable) {
		return { activeTurns: liveTurns, nextWakeAt: null };
	}
	return { activeTurns: liveTurns, nextWakeAt: earliestSleep };
}
