import type {
	CreateWorkspaceInput,
	RunnerBashResult,
	RunnerEntry,
	RunnerFindInput,
	RunnerFindResult,
	RunnerGrepInput,
	RunnerGrepResult,
	RunnerTransport,
	RunnerWorkspace,
} from "./remote-runner.ts";
import type { CommitOptions, PushOptions } from "./workspace.ts";
import type { RunnerCrashHooks } from "./crash-hooks.ts";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc } from "@earendil-works/pi-durable";

export interface RunnerCall {
	id: string;
	operation: string;
	workspaceId: string | null;
	args: Record<string, unknown>;
}

/**
 * The call a runner was handed, written before the hand-off so a replacement
 * instance can tell "never dispatched" from "dispatched, answer unknown".
 */
export interface RunnerCallDocValue {
	[key: string]: JsonValue;
	callId: string;
	operation: string;
	workspaceId: string | null;
	args: JsonValue;
	createdAt: number;
	deliveredAt: number | null;
}

export const RunnerCallDoc = defineDoc<RunnerCallDocValue>({
	kind: "pig.runner-call",
	version: 1,
	scope: "session",
	initial: () => ({
		callId: "",
		operation: "",
		workspaceId: null,
		args: {},
		createdAt: 0,
		deliveredAt: null,
	}),
	checkpointWhen: () => false,
});

export function emptyRunnerCall(doc: RunnerCallDocValue | null): boolean {
	return !doc || doc.callId === "";
}

/**
 * Only a call that was never handed to a runner may be dispatched. A call the
 * runner already received is never sent again: write, commit and push are not
 * idempotent, so an unknown outcome has to fail the attempt, not repeat it.
 */
export function takeCallForDispatch(doc: RunnerCallDocValue | null): RunnerCall | null {
	if (emptyRunnerCall(doc) || doc?.deliveredAt !== null) return null;
	const value = doc as RunnerCallDocValue;
	return {
		id: value.callId,
		operation: value.operation,
		workspaceId: value.workspaceId,
		args: value.args as Record<string, unknown>,
	};
}

/** What a fresh instance inherits from the previous one, if anything. */
export function staleCall(doc: RunnerCallDocValue | null): { callId: string; operation: string; delivered: boolean } | null {
	if (emptyRunnerCall(doc)) return null;
	const value = doc as RunnerCallDocValue;
	return {
		callId: value.callId,
		operation: value.operation,
		delivered: value.deliveredAt !== null,
	};
}

export interface RunnerBridgeOptions {
	/** Ask PiG's storage to remember the call so a poll can pick it up. */
	persist(call: RunnerCall): Promise<void>;
	/** Clear the slot once the call settled. */
	clear(callId: string): Promise<void>;
	/** Read the pending call for a poll, marking it delivered. */
	claim(): Promise<RunnerCall | null>;
	now: () => number;
	timeoutMs?: number;
	/** Called after a new call is persisted so push transports (e.g. WebSocket) can dispatch immediately. */
	onCallPersisted?(): void;
	crashHooks?: RunnerCrashHooks;
}

const DEFAULT_TIMEOUT_MS = 180_000;

/**
 * Bridges tool calls to a runner that polls us instead of listening. Each call
 * gets an id, is persisted, handed to the runner through a poll, and settled by
 * the runner's completion request.
 */
export class RunnerBridge {
	private readonly options: RunnerBridgeOptions;
	private readonly waiters = new Map<
		string,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();
	private readonly callWaiters = new Set<() => void>();
	private counter = 0;

	constructor(options: RunnerBridgeOptions) {
		this.options = options;
	}

	async call(operation: string, args: Record<string, unknown>, workspaceId?: string): Promise<unknown> {
		this.counter += 1;
		const id = `${this.options.now().toString(36)}-${this.counter}`;
		const call: RunnerCall = {
			id,
			operation,
			workspaceId: workspaceId ?? null,
			args,
		};
		const settled = new Promise<unknown>((resolve, reject) => {
			this.waiters.set(id, { resolve, reject });
		});
		try {
			await this.options.persist(call);
		} catch (error) {
			// A call the runner never sees must fail now, not when the wait expires.
			this.waiters.delete(id);
			throw error instanceof Error ? error : new Error(String(error));
		}
		this.wakeCallWaiters();
		this.options.onCallPersisted?.();
		const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				reject(
					new Error(
						`The runner did not answer ${operation} within ${Math.round(timeoutMs / 1000)}s.`,
					),
				);
			}, timeoutMs);
		});
		try {
			return await Promise.race([settled, timeout]);
		} finally {
			if (timer) clearTimeout(timer);
			this.waiters.delete(id);
			await this.options.clear(id).catch(() => undefined);
		}
	}

	async poll(): Promise<RunnerCall | null> {
		const call = await this.options.claim();
		if (call) {
			await this.options.crashHooks?.afterClaimBeforeReturn?.(call);
		}
		return call;
	}

	/**
	 * Wait for a call without spinning: the poll wakes as soon as this instance
	 * persists one, and otherwise when the wait elapses.
	 */
	async waitForCall(waitMs: number): Promise<void> {
		if (waitMs <= 0) return;
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.callWaiters.delete(done);
				resolve();
			};
			const timer = setTimeout(done, waitMs);
			this.callWaiters.add(done);
		});
	}

	private wakeCallWaiters(): void {
		for (const wake of [...this.callWaiters]) wake();
		this.callWaiters.clear();
	}

	async complete(callId: string, result: unknown, error: string | null): Promise<boolean> {
		const waiter = this.waiters.get(callId);
		if (!waiter) return false;
		this.waiters.delete(callId);
		if (error !== null) waiter.reject(new Error(error));
		else waiter.resolve(result);
		return true;
	}

	get pending(): number {
		return this.waiters.size;
	}
}

/** The same runner surface, carried by polls instead of inbound requests. */
export class OutboundRunnerClient implements RunnerTransport {
	private readonly bridge: RunnerBridge;

	constructor(bridge: RunnerBridge) {
		this.bridge = bridge;
	}

	private async call<T>(operation: string, args: Record<string, unknown>, workspaceId?: string): Promise<T> {
		return (await this.bridge.call(operation, args, workspaceId)) as T;
	}

	createWorkspace(input: CreateWorkspaceInput): Promise<RunnerWorkspace> {
		return this.call<RunnerWorkspace>("create-workspace", input as unknown as Record<string, unknown>);
	}

	read(workspaceId: string, path: string): Promise<{ content: string | null }> {
		return this.call("read", { path }, workspaceId);
	}

	write(workspaceId: string, path: string, content: string): Promise<unknown> {
		return this.call("write", { path, content }, workspaceId);
	}

	edit(
		workspaceId: string,
		path: string,
		edits: { oldText: string; newText: string }[],
	): Promise<unknown> {
		return this.call("edit", { path, edits }, workspaceId);
	}

	list(workspaceId: string, path: string): Promise<{ entries: RunnerEntry[] }> {
		return this.call("list", { path }, workspaceId);
	}

	grep(workspaceId: string, input: RunnerGrepInput): Promise<RunnerGrepResult> {
		return this.call("grep", input as unknown as Record<string, unknown>, workspaceId);
	}

	find(workspaceId: string, input: RunnerFindInput): Promise<RunnerFindResult> {
		return this.call("find", input as unknown as Record<string, unknown>, workspaceId);
	}

	bash(workspaceId: string, command: string, timeout?: number): Promise<RunnerBashResult> {
		return this.call("bash", { command, ...(timeout === undefined ? {} : { timeout }) }, workspaceId);
	}

	head(workspaceId: string): Promise<{ sha: string }> {
		return this.call("head", {}, workspaceId);
	}

	resetSoftTo(workspaceId: string, sha: string): Promise<unknown> {
		return this.call("reset-soft", { sha }, workspaceId);
	}

	changed(workspaceId: string): Promise<{ paths: string[] }> {
		return this.call("changed", {}, workspaceId);
	}

	revertWorkflows(workspaceId: string, paths: string[]): Promise<{ reverted: string[] }> {
		return this.call("revert-workflows", { paths }, workspaceId);
	}

	commit(workspaceId: string, options: CommitOptions): Promise<{ sha: string | null }> {
		return this.call("commit", options as unknown as Record<string, unknown>, workspaceId);
	}

	push(workspaceId: string, options: PushOptions, token: string): Promise<unknown> {
		return this.call("push", { ...options, token }, workspaceId);
	}

	resetConfig(workspaceId: string, repo: string): Promise<unknown> {
		return this.call("reset-config", { repo }, workspaceId);
	}

	remove(workspaceId: string, path: string): Promise<unknown> {
		return this.call("remove", { path }, workspaceId);
	}

	cleanup(workspaceId: string): Promise<unknown> {
		return this.call("cleanup", {}, workspaceId);
	}
}
