import { resolve } from "node:path";
import { abortError } from "../abort-error.ts";

interface MirrorLockState {
	locked: boolean;
	waiters: Array<() => void>;
}

const mirrorLocks = new Map<string, MirrorLockState>();

function releaseMirrorLock(key: string, state: MirrorLockState): void {
	const next = state.waiters.shift();
	if (next) {
		next();
		return;
	}
	state.locked = false;
	if (mirrorLocks.get(key) === state) {
		mirrorLocks.delete(key);
	}
}

function waitForMirrorLock(
	key: string,
	lockState: MirrorLockState,
	signal?: AbortSignal | undefined,
): Promise<void> {
	return new Promise<void>((resolvePromise, rejectPromise) => {
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			const index = lockState.waiters.indexOf(wake);
			if (index >= 0) lockState.waiters.splice(index, 1);
			if (
				!lockState.locked &&
				lockState.waiters.length === 0 &&
				mirrorLocks.get(key) === lockState
			) {
				mirrorLocks.delete(key);
			}
			rejectPromise(abortError(signal!));
		};
		const wake = () => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			if (signal?.aborted) {
				// Abort raced with wakeup: pass ownership along before rejecting so the queue never stalls.
				releaseMirrorLock(key, lockState);
				rejectPromise(abortError(signal));
				return;
			}
			resolvePromise();
		};
		lockState.waiters.push(wake);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function withMirrorLock<T>(
	mirrorDir: string,
	operation: () => Promise<T>,
	signal?: AbortSignal | undefined,
): Promise<T> {
	if (signal?.aborted) throw abortError(signal);
	const key = resolve(mirrorDir);
	let state = mirrorLocks.get(key);
	if (!state) {
		state = { locked: false, waiters: [] };
		mirrorLocks.set(key, state);
	}

	if (!state.locked) {
		state.locked = true;
	} else {
		await waitForMirrorLock(key, state, signal);
	}

	try {
		if (signal?.aborted) throw abortError(signal);
		return await operation();
	} finally {
		releaseMirrorLock(key, state);
	}
}
