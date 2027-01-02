import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	AssistantEntry,
	type Conversation,
	type EntryId,
	type SettledSubmissionRecord,
	type UserInput,
} from "@earendil-works/pi-durable";
import { errorMessage } from "../error-text.ts";
import {
	summarizePromptCache,
	type PromptCacheMetrics,
} from "./prompt-cache.ts";

/**
 * One conversation turn: submit an input, wait for it under a deadline and an
 * abort signal, and read what the model answered.
 *
 * Every place PiG runs an agent loop — a GitHub job in-process, a WeChat turn,
 * or a remote coding brief — goes through here, so a durable conversation
 * behaves the same wherever it runs and the failure rules exist once.
 */

interface EntrySlice {
	finalText: string;
	cacheMetrics: PromptCacheMetrics;
}

export type ConversationTurn =
	| ({ kind: "done"; settled: SettledSubmissionRecord } & EntrySlice)
	| { kind: "unanswered"; settled: SettledSubmissionRecord; reason: string; detail?: JsonValue }
	| { kind: "timeout" }
	| { kind: "aborted" }
	| { kind: "error"; error: unknown };

export type FailedTurn = Exclude<ConversationTurn, { kind: "done" }>;

export interface ConversationTurnInput {
	conversation: Conversation;
	content: UserInput;
	requestId: string;
	whenBusy?: "steer" | "followUp" | "reject";
	timeoutMs: number;
	signal: AbortSignal;
	context: Context;
	/** Called once when the deadline passes, before the run is aborted. */
	onTimeout?(): void;
	/** How many transcript entries to read back when the turn answers. */
	limit?: number;
	/**
	 * Count cache usage only for entries added after this one, for a
	 * conversation that outlives the turn (a WeChat chat).
	 */
	sinceEntryId?: number;
}

interface EntryLike {
	kind: string;
	model?: readonly unknown[];
}

export function assistantText(entries: readonly EntryLike[]): string {
	for (const entry of entries) {
		if (entry.kind !== AssistantEntry.kind) continue;
		const parts: string[] = [];
		for (const raw of entry.model ?? []) {
			const message = raw as { role?: string; content?: unknown };
			if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
			for (const block of message.content) {
				const candidate = block as { type?: string; text?: string };
				if (candidate.type === "text" && typeof candidate.text === "string") {
					parts.push(candidate.text);
				}
			}
		}
		const text = parts.join("\n").trim();
		if (text !== "") return text;
	}
	return "";
}

/** The text and cache usage of everything in a conversation. */
export async function readConversationText(
	conversation: Conversation,
	context: Context,
	limit = 200,
): Promise<EntrySlice> {
	const page = await conversation.entries({}, limit, undefined, context);
	return {
		finalText: assistantText(page.items),
		cacheMetrics: summarizePromptCache(page.items),
	};
}

async function readAnswer(
	input: ConversationTurnInput,
	settled: SettledSubmissionRecord,
): Promise<EntrySlice> {
	const sinceEntryId = input.sinceEntryId;
	const page = await input.conversation.entries(
		sinceEntryId !== undefined ? { minEntryId: (sinceEntryId + 1) as EntryId } : {},
		input.limit ?? 200,
		undefined,
		input.context,
	);
	let answer =
		settled.answer !== undefined
			? page.items.find((entry) => entry.id === settled.answer)
			: undefined;
	if (
		answer === undefined &&
		sinceEntryId !== undefined &&
		settled.answer !== undefined &&
		settled.answer <= sinceEntryId
	) {
		const fallback = await input.conversation.entries(
			{ minEntryId: settled.answer, maxEntryId: settled.answer },
			1,
			undefined,
			input.context,
		);
		answer = fallback.items.find((entry) => entry.id === settled.answer);
	}
	const turnEntries =
		sinceEntryId === undefined
			? page.items
			: page.items.filter((entry) => entry.id > sinceEntryId);
	const metricsSource = turnEntries.length > 0 ? turnEntries : answer ? [answer] : page.items;
	return {
		finalText: assistantText(answer ? [answer] : page.items),
		cacheMetrics: summarizePromptCache(metricsSource),
	};
}

function abortRace(signal: AbortSignal): { promise: Promise<"aborted">; dispose(): void } {
	let listener: (() => void) | null = null;
	const promise = new Promise<"aborted">((resolve) => {
		if (signal.aborted) {
			resolve("aborted");
			return;
		}
		listener = () => resolve("aborted");
		signal.addEventListener("abort", listener, { once: true });
	});
	return {
		promise,
		dispose() {
			if (listener) signal.removeEventListener("abort", listener);
			listener = null;
		},
	};
}

export async function runConversationTurn(
	input: ConversationTurnInput,
): Promise<ConversationTurn> {
	const { conversation, signal } = input;
	let submission;
	try {
		submission = await conversation.submit(
			{
				type: "input",
				content: input.content,
				requestId: input.requestId,
				...(input.whenBusy ? { whenBusy: input.whenBusy } : {}),
			},
			input.context,
		);
	} catch (error) {
		return signal.aborted ? { kind: "aborted" } : { kind: "error", error };
	}

	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		input.onTimeout?.();
		void conversation.abort(BACKGROUND_CONTEXT).catch(() => undefined);
	}, input.timeoutMs);
	(timer as { unref?: () => void }).unref?.();

	const wait = submission.wait(input.context);
	const aborted = abortRace(signal);
	let settled: SettledSubmissionRecord;
	try {
		const outcome = await Promise.race([wait, aborted.promise]);
		if (outcome === "aborted") {
			wait.catch(() => {});
			return { kind: "aborted" };
		}
		if (timedOut) return { kind: "timeout" };
		if (signal.aborted) return { kind: "aborted" };
		settled = outcome;
	} catch (error) {
		if (timedOut) return { kind: "timeout" };
		return signal.aborted ? { kind: "aborted" } : { kind: "error", error };
	} finally {
		clearTimeout(timer);
		aborted.dispose();
	}

	if (settled.status !== "done") {
		return {
			kind: "unanswered",
			settled,
			reason: settled.reason,
			...(settled.detail !== undefined ? { detail: settled.detail } : {}),
		};
	}
	try {
		return { kind: "done", settled, ...(await readAnswer(input, settled)) };
	} catch (error) {
		return { kind: "error", error };
	}
}

const RETRYABLE_REASONS: ReadonlySet<string> = new Set([
	"model_error",
	"interrupted",
	"unknown",
]);

export interface ConversationFailure {
	status: "failed" | "timeout" | "aborted";
	reason?: string;
	error: string;
	retryable: boolean;
}

/**
 * The failure a caller reports for a turn that produced no answer. A run that
 * was cut off is retryable; a run that was refused or cancelled is not.
 */
export function describeTurnFailure(
	turn: FailedTurn,
	labels: { who: string; what: string },
): ConversationFailure {
	switch (turn.kind) {
		case "aborted":
			return {
				status: "aborted",
				error: `The ${labels.what} was cancelled.`,
				retryable: false,
			};
		case "timeout":
			return {
				status: "timeout",
				error: `${labels.who} timed out while working on ${labels.what}.`,
				retryable: false,
			};
		case "error":
			return {
				status: "failed",
				error: `${labels.who} failed while working on ${labels.what}: ${errorMessage(turn.error)}`,
				retryable: true,
			};
		case "unanswered": {
			const suffix =
				turn.detail === undefined
					? ""
					: `: ${typeof turn.detail === "string" ? turn.detail : JSON.stringify(turn.detail)}`.slice(
							0,
							3000,
						);
			return {
				status: "failed",
				reason: turn.reason,
				error: `${labels.who} could not finish ${labels.what} (${turn.reason})${suffix}`,
				retryable: RETRYABLE_REASONS.has(turn.reason),
			};
		}
	}
}
