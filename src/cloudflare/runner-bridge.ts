import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import {
	RunnerBridge,
	RunnerCallQueueDoc,
	takeNextCallForDispatch,
	type RunnerCall,
	type RunnerCallQueueDocValue,
	type RunnerCallRecord,
} from "../durable/outbound-runner.ts";

export interface DurableRunnerBridgeOptions {
	getHarness: () => Pick<Harness, "commit">;
	onCallPersisted?: () => void;
	now?: () => number;
}

interface EphemeralCallSecrets {
	gitToken?: string;
	token?: string;
}

/**
 * Bridges outbound runner calls through Durable Object `pi-durable` storage.
 * Pending calls live in `RunnerCallQueueDoc` so a replacement instance can tell
 * undelivered calls from in-flight ones, while short-lived GitHub installation
 * tokens (`gitToken`, `token`) stay in memory only and are never persisted at rest.
 */
export function createDurableRunnerBridge(options: DurableRunnerBridgeOptions): RunnerBridge {
	const now = options.now ?? (() => Date.now());
	const ephemeralSecrets = new Map<string, EphemeralCallSecrets>();

	const commitQueue = <T>(
		mutate: (
			calls: Record<string, RunnerCallRecord>,
			doc: RunnerCallQueueDocValue,
		) => {
			nextCalls?: Record<string, RunnerCallRecord>;
			result: T;
		},
	): Promise<T> =>
		options.getHarness().commit(async (tx) => {
			const doc = await tx.doc(RunnerCallQueueDoc);
			const { nextCalls, result } = mutate(doc.calls, doc);
			if (nextCalls !== undefined) {
				doc.calls = nextCalls;
			}
			return result;
		}, BACKGROUND_CONTEXT);

	return new RunnerBridge({
		now,
		persist: async (call: RunnerCall) => {
			const persistedArgs = JSON.parse(JSON.stringify(call.args ?? {})) as Record<string, unknown>;
			const secrets: EphemeralCallSecrets = {};
			if (typeof persistedArgs.gitToken === "string" && persistedArgs.gitToken) {
				secrets.gitToken = persistedArgs.gitToken;
				persistedArgs.gitToken = "";
			}
			if (typeof persistedArgs.token === "string" && persistedArgs.token) {
				secrets.token = persistedArgs.token;
				persistedArgs.token = "";
			}
			if (secrets.gitToken !== undefined || secrets.token !== undefined) {
				ephemeralSecrets.set(call.id, secrets);
			}
			await commitQueue((calls) => ({
				nextCalls: {
					...calls,
					[call.id]: {
						callId: call.id,
						operation: call.operation,
						args: persistedArgs as never,
						createdAt: now(),
						deliveredAt: null,
					},
				},
				result: undefined,
			}));
		},
		clear: async (callId: string) => {
			ephemeralSecrets.delete(callId);
			await commitQueue((calls) => {
				if (!(callId in calls)) return { result: undefined };
				const nextCalls = { ...calls };
				delete nextCalls[callId];
				return { nextCalls, result: undefined };
			});
		},
		claim: async (): Promise<RunnerCall | null> => {
			const claimed = await commitQueue<RunnerCall | null>((calls, doc) => {
				const call = takeNextCallForDispatch(doc);
				if (!call) return { result: null };
				const existing = calls[call.id];
				if (!existing) return { result: null };
				return {
					nextCalls: {
						...calls,
						[call.id]: {
							...existing,
							deliveredAt: now(),
						},
					},
					result: call,
				};
			});
			if (!claimed) return null;
			const secrets = ephemeralSecrets.get(claimed.id);
			if (secrets) {
				ephemeralSecrets.delete(claimed.id);
				if (secrets.gitToken !== undefined) claimed.args.gitToken = secrets.gitToken;
				if (secrets.token !== undefined) claimed.args.token = secrets.token;
			}
			return claimed;
		},
		...(options.onCallPersisted ? { onCallPersisted: options.onCallPersisted } : {}),
	});
}
