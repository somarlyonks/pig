import { resolve } from "node:path";
import { abortError } from "../abort-error.ts";
import type { GitAuth } from "./exec.ts";
import {
	executeMirrorSyncBatch,
	toMirrorRef,
	type QueuedSyncRequest,
} from "./mirror-fetch.ts";
import { withMirrorLock } from "./mirror-lock.ts";
import { assertSafeGitRef } from "./safety.ts";

interface MirrorSyncQueueState {
	pending: QueuedSyncRequest[];
	drainScheduled: boolean;
}

const mirrorSyncQueues = new Map<string, MirrorSyncQueueState>();

function cleanupMirrorSyncQueue(key: string, state: MirrorSyncQueueState): void {
	if (
		state.pending.length === 0 &&
		!state.drainScheduled &&
		mirrorSyncQueues.get(key) === state
	) {
		mirrorSyncQueues.delete(key);
	}
}

function detachQueuedAbort(req: QueuedSyncRequest): void {
	if (req.signal && req.onQueuedAbort) {
		req.signal.removeEventListener("abort", req.onQueuedAbort);
		req.onQueuedAbort = undefined;
	}
}

function isCandidateActive(candidate: QueuedSyncRequest): boolean {
	if (candidate.settled) {
		detachQueuedAbort(candidate);
		return false;
	}
	if (candidate.signal?.aborted) {
		detachQueuedAbort(candidate);
		candidate.settled = true;
		candidate.reject(abortError(candidate.signal));
		return false;
	}
	return true;
}

function isCompatibleWithBatch(
	candidate: QueuedSyncRequest,
	remoteUrl: string,
	targetToRef: ReadonlyMap<string, string>,
): boolean {
	if (candidate.remoteUrl !== remoteUrl || candidate.hasTargetCollision) return false;
	for (const { ref, targetRef } of candidate.refSpecs) {
		const existingRef = targetToRef.get(targetRef);
		if (existingRef !== undefined && existingRef !== ref) return false;
	}
	return true;
}

function drainCompatibleSyncBatch(pending: QueuedSyncRequest[]): QueuedSyncRequest[] {
	let head: QueuedSyncRequest | undefined;
	while (pending.length > 0) {
		const candidate = pending.shift()!;
		if (!isCandidateActive(candidate)) continue;
		detachQueuedAbort(candidate);
		head = candidate;
		break;
	}
	if (!head) return [];

	// A single caller with colliding targetRefs must run sequentially by itself.
	if (head.hasTargetCollision) {
		return [head];
	}

	const batch: QueuedSyncRequest[] = [head];
	const targetToRef = new Map<string, string>();
	for (const { ref, targetRef } of head.refSpecs) {
		targetToRef.set(targetRef, ref);
	}

	const remaining: QueuedSyncRequest[] = [];
	for (const candidate of pending) {
		if (!isCandidateActive(candidate)) continue;
		if (isCompatibleWithBatch(candidate, head.remoteUrl, targetToRef)) {
			detachQueuedAbort(candidate);
			for (const { ref, targetRef } of candidate.refSpecs) {
				targetToRef.set(targetRef, ref);
			}
			batch.push(candidate);
		} else {
			remaining.push(candidate);
		}
	}

	pending.length = 0;
	pending.push(...remaining);
	return batch;
}

function scheduleMirrorSync(key: string, mirrorDir: string, state: MirrorSyncQueueState): void {
	if (state.drainScheduled) return;
	state.drainScheduled = true;
	void withMirrorLock(mirrorDir, async () => {
		// Yield one microtask so concurrent callers initiated in the same turn coalesce into one batch.
		await Promise.resolve();
		const batch = drainCompatibleSyncBatch(state.pending);
		state.drainScheduled = false;
		if (state.pending.length > 0) {
			scheduleMirrorSync(key, mirrorDir, state);
		} else {
			cleanupMirrorSyncQueue(key, state);
		}
		if (batch.length === 0) return;
		try {
			await executeMirrorSyncBatch(mirrorDir, batch);
		} finally {
			cleanupMirrorSyncQueue(key, state);
		}
	}).catch((error) => {
		state.drainScheduled = false;
		const orphaned = state.pending.splice(0, state.pending.length);
		cleanupMirrorSyncQueue(key, state);
		for (const req of orphaned) {
			detachQueuedAbort(req);
			if (!req.settled) {
				req.settled = true;
				req.reject(error);
			}
		}
	});
}

export async function syncRepoMirror(options: {
	mirrorDir: string;
	remoteUrl: string;
	refs: string[];
	auth: GitAuth;
	/**
	 * Optional skip hint mapping ref names to expected commit SHAs.
	 * Only skips remote fetches when all requesting callers agree and the mirror ref
	 * already points to that commit; when it does not match, the ref is fetched to
	 * the remote tip rather than pinned to the expected SHA.
	 */
	expectedCommits?: Readonly<Record<string, string>> | undefined;
	signal?: AbortSignal | undefined;
}): Promise<void> {
	for (const ref of options.refs) {
		assertSafeGitRef(ref);
	}
	if (options.signal?.aborted) throw abortError(options.signal);

	const uniqueRefs = [...new Set(options.refs)];
	const refSpecs = uniqueRefs.map((ref) => ({ ref, targetRef: toMirrorRef(ref) }));
	const hasTargetCollision =
		new Set(refSpecs.map((entry) => entry.targetRef)).size !== refSpecs.length;
	const key = resolve(options.mirrorDir);

	let state = mirrorSyncQueues.get(key);
	if (!state) {
		state = { pending: [], drainScheduled: false };
		mirrorSyncQueues.set(key, state);
	}
	const queueState = state;

	await new Promise<void>((resolvePromise, rejectPromise) => {
		const request: QueuedSyncRequest = {
			remoteUrl: options.remoteUrl,
			refSpecs,
			hasTargetCollision,
			auth: options.auth,
			expectedCommits: options.expectedCommits,
			signal: options.signal,
			settled: false,
			resolve: resolvePromise,
			reject: rejectPromise,
		};

		if (options.signal) {
			const signal = options.signal;
			const onQueuedAbort = () => {
				if (request.settled) return;
				request.settled = true;
				request.onQueuedAbort = undefined;
				const index = queueState.pending.indexOf(request);
				if (index >= 0) queueState.pending.splice(index, 1);
				cleanupMirrorSyncQueue(key, queueState);
				rejectPromise(abortError(signal));
			};
			request.onQueuedAbort = onQueuedAbort;
			signal.addEventListener("abort", onQueuedAbort, { once: true });
		}

		queueState.pending.push(request);
		scheduleMirrorSync(key, options.mirrorDir, queueState);
	});
}
