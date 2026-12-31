import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import {
	RunnerBridge,
	RunnerCallQueueDoc,
	takeNextCallForDispatch,
	type RunnerCall,
	type RunnerCallQueueDocValue,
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

	const commitQueue = <T>(mutate: (doc: RunnerCallQueueDocValue) => T): Promise<T> =>
		options.getHarness().commit(async (tx) => {
			const doc = await tx.doc(RunnerCallQueueDoc);
			return mutate(doc);
		}, BACKGROUND_CONTEXT);

	return new RunnerBridge({
		now,
		persist: async (call: RunnerCall) => {
			const persistedArgs: Record<string, unknown> = { ...(call.args ?? {}) };
			const secrets: EphemeralCallSecrets = {};
			if (typeof persistedArgs.gitToken === "string" && persistedArgs.gitToken) {
				secrets.gitToken = persistedArgs.gitToken;
				persistedArgs.gitToken = "";
			}
			if (typeof persistedArgs.token === "string" && persistedArgs.token) {
				secrets.token = persistedArgs.token;
				persistedArgs.token = "";
			}
			const hasSecrets = secrets.gitToken !== undefined || secrets.token !== undefined;
			if (hasSecrets) {
				ephemeralSecrets.set(call.id, secrets);
			}
			try {
				await commitQueue((doc) => {
					if (!doc.calls) {
						doc.calls = {};
					}
					doc.calls[call.id] = {
						callId: call.id,
						operation: call.operation,
						args: persistedArgs as never,
						createdAt: now(),
						deliveredAt: null,
					};
					return undefined;
				});
			} catch (error) {
				if (hasSecrets) ephemeralSecrets.delete(call.id);
				throw error;
			}
		},
		clear: async (callId: string) => {
			ephemeralSecrets.delete(callId);
			await commitQueue((doc) => {
				if (doc.calls && callId in doc.calls) {
					delete doc.calls[callId];
				}
				return undefined;
			});
		},
		claim: async (): Promise<RunnerCall | null> => {
			const claimed = await commitQueue<RunnerCall | null>((doc) => {
				const call = takeNextCallForDispatch(doc);
				if (!call) return null;
				const existing = doc.calls?.[call.id];
				if (!existing) return null;
				existing.deliveredAt = now();
				return call;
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
