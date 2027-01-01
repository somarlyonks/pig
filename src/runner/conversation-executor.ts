import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type {
	Conversation,
	ConversationId,
	Extension,
	Harness,
} from "@earendil-works/pi-durable";
import {
	describeTurnFailure,
	runConversationTurn,
	type ConversationTurn,
} from "../durable/conversation-run.ts";
import type { PromptCacheMetrics } from "../durable/prompt-cache.ts";
import type {
	BriefModelSpec,
	RunnerBriefRequest,
} from "../durable/runner-brief.ts";
import type { BriefStoreTransaction, RunnerBriefStore } from "./brief-store.ts";
import { ensureProxiedProvider } from "./model-proxy.ts";
import type { BriefSandbox } from "./sandbox.ts";

export interface ActiveBriefControl {
	controller: AbortController;
	conversation: Conversation | null;
	sandbox: BriefSandbox | null;
}

export async function closeControlSandbox(control: ActiveBriefControl): Promise<void> {
	if (!control.sandbox) return;
	await control.sandbox.close().catch(() => undefined);
	control.sandbox = null;
}

export interface PreparedBriefMirror {
	repoDir: string;
	mirrorDir: string;
	remoteUrl: string;
}

export type WithPreparedBriefMirror = <T>(
	brief: RunnerBriefRequest,
	refs: string[],
	control: ActiveBriefControl,
	run: (paths: PreparedBriefMirror) => Promise<T>,
	expectedCommits?: Readonly<Record<string, string>>,
) => Promise<T>;

export interface SandboxBinding {
	sandbox: BriefSandbox;
	signal: AbortSignal;
}

export class SandboxRegistry {
	private readonly active = new Map<number, SandboxBinding>();

	readonly lookup = (conversationId: ConversationId): SandboxBinding | undefined => {
		return this.active.get(Number(conversationId));
	};

	bind(conversationId: ConversationId, binding: SandboxBinding): () => void {
		const key = Number(conversationId);
		this.active.set(key, binding);
		return () => {
			if (this.active.get(key) === binding) {
				this.active.delete(key);
			}
		};
	}

	clear(): void {
		this.active.clear();
	}
}

export type ConversationInitHook = (
	tx: BriefStoreTransaction,
	conversationId: ConversationId,
) => Promise<void>;

export type UnansweredTurn = Extract<ConversationTurn, { kind: "unanswered" }>;

export interface UnansweredTurnContext {
	conversation: Conversation;
	turn: UnansweredTurn;
	startedAt: number;
	timeoutMs: number;
	signal: AbortSignal;
}

export type UnansweredTurnResolution =
	| { kind: "recovered"; finalText: string; cacheMetrics?: PromptCacheMetrics }
	| { kind: "turn"; turn: ConversationTurn };

export interface RunConversationParams {
	briefId: string;
	kind: RunnerBriefRequest["kind"];
	cwd: string;
	prompt: string;
	instructions: string;
	model: BriefModelSpec;
	maxTurns: number;
	timeoutMs: number;
	signal: AbortSignal;
	extensions: Extension[];
	sandbox?: BriefSandbox | null;
	onConversation?: (conversation: Conversation) => void;
	initConversation?: ConversationInitHook;
	onUnansweredTurn?: (
		ctx: UnansweredTurnContext,
	) => Promise<UnansweredTurnResolution | null>;
}

export interface ConversationExecutionResult {
	status: "done" | "failed" | "timeout" | "aborted";
	reason?: string;
	conversationId?: ConversationId;
	finalText: string;
	error: string | null;
	retryable: boolean;
	cacheMetrics?: PromptCacheMetrics;
}

export interface ConversationExecutorDeps {
	harness: Harness;
	store: RunnerBriefStore;
	sandboxes: SandboxRegistry;
	mutableModels: MutableModels | null;
	pigUrl: string | undefined;
	token: string;
}

function toExecutionResult(
	conversationId: ConversationId,
	turn: ConversationTurn,
): ConversationExecutionResult {
	if (turn.kind !== "done") {
		return {
			...describeTurnFailure(turn, { who: "Runner Pi", what: "this brief" }),
			finalText: "",
		};
	}
	return {
		status: "done",
		conversationId,
		finalText: turn.finalText,
		error: null,
		retryable: false,
		...(turn.cacheMetrics.requests > 0 ? { cacheMetrics: turn.cacheMetrics } : {}),
	};
}

export class ConversationExecutor {
	private readonly deps: ConversationExecutorDeps;

	constructor(deps: ConversationExecutorDeps) {
		this.deps = deps;
	}

	private prepareModel(spec: BriefModelSpec): void {
		if (!this.deps.mutableModels) return;
		if (!this.deps.pigUrl) {
			throw new Error(
				"Runner cannot execute model briefs without PIG_RUNNER_URL for the Worker model proxy.",
			);
		}
		ensureProxiedProvider(this.deps.mutableModels, spec, this.deps.pigUrl, this.deps.token);
	}

	private async resolveConversation(params: RunConversationParams): Promise<Conversation> {
		const existingId = await this.deps.store.getConversationId(params.briefId);
		if (existingId !== null) {
			const existing = await this.deps.harness.conversation(existingId, BACKGROUND_CONTEXT);
			if (existing) return existing;
		}
		return this.deps.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					model: { provider: params.model.provider, modelId: params.model.id },
					...(params.model.thinking ? { thinkingLevel: params.model.thinking } : {}),
					cwd: params.cwd,
					extensions: params.extensions,
					instructions: params.instructions,
					maxTurns: params.maxTurns,
				},
				init: async (tx, conversationId) => {
					await params.initConversation?.(tx, conversationId);
					await this.deps.store.recordPendingConversation(
						tx,
						params.briefId,
						params.kind,
						conversationId,
					);
				},
			},
			BACKGROUND_CONTEXT,
		);
	}

	async run(params: RunConversationParams): Promise<ConversationExecutionResult> {
		this.prepareModel(params.model);
		const startedAt = Date.now();
		const conversation = await this.resolveConversation(params);
		params.onConversation?.(conversation);

		const unbind = params.sandbox
			? this.deps.sandboxes.bind(conversation.id, {
					sandbox: params.sandbox,
					signal: params.signal,
				})
			: null;

		try {
			let turn = await runConversationTurn({
				conversation,
				content: params.prompt,
				requestId: `brief:${params.briefId}`,
				whenBusy: "reject",
				timeoutMs: params.timeoutMs,
				signal: params.signal,
				context: BACKGROUND_CONTEXT,
			});

			if (turn.kind === "unanswered" && params.onUnansweredTurn) {
				const resolution = await params.onUnansweredTurn({
					conversation,
					turn,
					startedAt,
					timeoutMs: params.timeoutMs,
					signal: params.signal,
				});
				if (resolution?.kind === "recovered") {
					return {
						status: "done",
						conversationId: conversation.id,
						finalText: resolution.finalText,
						error: null,
						retryable: false,
						...(resolution.cacheMetrics ? { cacheMetrics: resolution.cacheMetrics } : {}),
					};
				}
				if (resolution?.kind === "turn") {
					turn = resolution.turn;
				}
			}

			return toExecutionResult(conversation.id, turn);
		} finally {
			unbind?.();
		}
	}
}
