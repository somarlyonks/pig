import { access, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { abortError } from "../abort-error.ts";
import { GitError, runGit, type GitAuth } from "./exec.ts";
import { assertSafeGitRef, withGitAskpass } from "./safety.ts";
import {
	addLocalExclude,
	assertCheckoutBranch,
	checkoutFetchHead,
	initRepoWithOrigin,
	repositoryUrl,
} from "./worktree.ts";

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
		const lockState = state;
		await new Promise<void>((resolvePromise, rejectPromise) => {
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

	try {
		if (signal?.aborted) throw abortError(signal);
		return await operation();
	} finally {
		releaseMirrorLock(key, state);
	}
}

function toMirrorRef(ref: string): string {
	// Store each fetched ref under a deterministic local mirror ref so
	// concurrent worktrees/checkouts can resolve them without racing on FETCH_HEAD.
	const safeLocal = ref.replace(/[^A-Za-z0-9/_.-]/g, "_").replace(/^\/+/, "");
	return safeLocal.startsWith("refs/") ? safeLocal : `refs/pig-mirror/${safeLocal}`;
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/i;

interface RefSpec {
	ref: string;
	targetRef: string;
}

interface QueuedSyncRequest {
	remoteUrl: string;
	refSpecs: RefSpec[];
	hasTargetCollision: boolean;
	auth: GitAuth;
	expectedCommits: Readonly<Record<string, string>> | undefined;
	signal: AbortSignal | undefined;
	settled: boolean;
	resolve: () => void;
	reject: (error: unknown) => void;
	onQueuedAbort?: (() => void) | undefined;
}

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

function drainCompatibleSyncBatch(pending: QueuedSyncRequest[]): QueuedSyncRequest[] {
	let head: QueuedSyncRequest | undefined;
	while (pending.length > 0) {
		const candidate = pending.shift()!;
		detachQueuedAbort(candidate);
		if (candidate.settled) continue;
		if (candidate.signal?.aborted) {
			candidate.settled = true;
			candidate.reject(abortError(candidate.signal));
			continue;
		}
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
		if (candidate.settled) {
			detachQueuedAbort(candidate);
			continue;
		}
		if (candidate.signal?.aborted) {
			detachQueuedAbort(candidate);
			candidate.settled = true;
			candidate.reject(abortError(candidate.signal));
			continue;
		}
		let compatible =
			candidate.remoteUrl === head.remoteUrl && !candidate.hasTargetCollision;
		if (compatible) {
			for (const { ref, targetRef } of candidate.refSpecs) {
				const existingRef = targetToRef.get(targetRef);
				if (existingRef !== undefined && existingRef !== ref) {
					compatible = false;
					break;
				}
			}
		}
		if (compatible) {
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

async function findSyncedMirrorRefs(
	mirrorDir: string,
	refSpecs: RefSpec[],
	activeCallers: ReadonlySet<QueuedSyncRequest>,
	signal: AbortSignal,
): Promise<Set<string>> {
	const candidates: Array<{ ref: string; targetRef: string; expectedSha: string }> = [];
	for (const { ref, targetRef } of refSpecs) {
		let agreedSha: string | undefined;
		let allMatch = true;
		let requesterCount = 0;
		for (const req of activeCallers) {
			if (!req.refSpecs.some((spec) => spec.ref === ref)) continue;
			requesterCount++;
			const expected = req.expectedCommits?.[ref];
			if (!expected || !FULL_COMMIT_SHA_RE.test(expected)) {
				allMatch = false;
				break;
			}
			const normalized = expected.toLowerCase();
			if (agreedSha === undefined) {
				agreedSha = normalized;
			} else if (agreedSha !== normalized) {
				allMatch = false;
				break;
			}
		}
		if (requesterCount > 0 && allMatch && agreedSha !== undefined) {
			candidates.push({ ref, targetRef, expectedSha: agreedSha });
		}
	}

	const synced = new Set<string>();
	if (candidates.length === 0 || signal.aborted) return synced;

	const batched = await runGit(
		["rev-parse", ...candidates.map((entry) => `${entry.targetRef}^{commit}`)],
		{ cwd: mirrorDir, signal, allowFailure: true },
	);
	if (signal.aborted) return synced;

	if (batched.code === 0) {
		const lines = batched.stdout
			.trim()
			.split("\n")
			.filter((line) => line.length > 0);
		if (lines.length === candidates.length) {
			for (let i = 0; i < candidates.length; i++) {
				if (lines[i]!.toLowerCase() === candidates[i]!.expectedSha) {
					synced.add(candidates[i]!.ref);
				}
			}
			return synced;
		}
	}

	if (candidates.length === 1) return synced;

	for (const candidate of candidates) {
		if (signal.aborted) break;
		const single = await runGit(
			["rev-parse", "--verify", "--quiet", `${candidate.targetRef}^{commit}`],
			{ cwd: mirrorDir, signal, allowFailure: true },
		);
		if (signal.aborted) break;
		if (single.code === 0 && single.stdout.trim().toLowerCase() === candidate.expectedSha) {
			synced.add(candidate.ref);
		}
	}

	return synced;
}

async function executeMirrorSyncBatch(
	mirrorDir: string,
	batch: QueuedSyncRequest[],
): Promise<void> {
	const batchController = new AbortController();
	const activeCallers = new Set<QueuedSyncRequest>();
	const abortCleanups = new Map<QueuedSyncRequest, () => void>();

	const settleResolve = (req: QueuedSyncRequest): void => {
		if (req.settled) return;
		req.settled = true;
		activeCallers.delete(req);
		abortCleanups.get(req)?.();
		abortCleanups.delete(req);
		req.resolve();
	};

	const settleReject = (req: QueuedSyncRequest, error: unknown): void => {
		if (req.settled) return;
		req.settled = true;
		activeCallers.delete(req);
		abortCleanups.get(req)?.();
		abortCleanups.delete(req);
		req.reject(error);
	};

	for (const req of batch) {
		if (req.settled) continue;
		if (req.signal?.aborted) {
			settleReject(req, abortError(req.signal));
			continue;
		}
		activeCallers.add(req);
		if (req.signal) {
			const signal = req.signal;
			const onAbort = () => {
				if (req.settled) return;
				settleReject(req, abortError(signal));
				if (activeCallers.size === 0 && !batchController.signal.aborted) {
					batchController.abort(abortError(signal));
				}
			};
			signal.addEventListener("abort", onAbort, { once: true });
			abortCleanups.set(req, () => signal.removeEventListener("abort", onAbort));
		}
	}

	if (activeCallers.size === 0) return;

	try {
		const hadMirrorHead = await pathExists(join(mirrorDir, "HEAD"));
		if (batchController.signal.aborted || activeCallers.size === 0) return;
		if (!hadMirrorHead) {
			await mkdir(mirrorDir, { recursive: true });
			await runGit(["init", "--bare", "-q"], {
				cwd: mirrorDir,
				signal: batchController.signal,
			});
			if (batchController.signal.aborted || activeCallers.size === 0) return;
		}

		const head = batch[0]!;
		if (head.hasTargetCollision) {
			if (!activeCallers.has(head)) return;
			for (const { ref, targetRef } of head.refSpecs) {
				if (batchController.signal.aborted || !activeCallers.has(head)) return;
				await runGit(
					["fetch", "--no-tags", "--force", head.remoteUrl, `${ref}:${targetRef}`],
					{ cwd: mirrorDir, auth: head.auth, signal: batchController.signal },
				);
			}
			settleResolve(head);
			return;
		}

		const mergedRefSpecs: RefSpec[] = [];
		const seenRefs = new Set<string>();
		for (const req of activeCallers) {
			for (const spec of req.refSpecs) {
				if (!seenRefs.has(spec.ref)) {
					seenRefs.add(spec.ref);
					mergedRefSpecs.push(spec);
				}
			}
		}

		const syncedRefs =
			hadMirrorHead && mergedRefSpecs.length > 0
				? await findSyncedMirrorRefs(
						mirrorDir,
						mergedRefSpecs,
						activeCallers,
						batchController.signal,
					)
				: new Set<string>();
		if (batchController.signal.aborted || activeCallers.size === 0) return;

		const callerNeededRefs = new Map<QueuedSyncRequest, Set<string>>();
		for (const req of [...activeCallers]) {
			const needed = new Set<string>();
			for (const { ref } of req.refSpecs) {
				if (!syncedRefs.has(ref)) needed.add(ref);
			}
			if (needed.size === 0) {
				settleResolve(req);
			} else {
				callerNeededRefs.set(req, needed);
			}
		}
		if (activeCallers.size === 0 || batchController.signal.aborted) return;

		const neededRefSpecs = mergedRefSpecs.filter(({ ref }) => {
			for (const req of activeCallers) {
				if (callerNeededRefs.get(req)?.has(ref)) return true;
			}
			return false;
		});
		if (neededRefSpecs.length === 0) {
			for (const req of [...activeCallers]) settleResolve(req);
			return;
		}

		const pickActiveCaller = (): QueuedSyncRequest => {
			for (const req of activeCallers) return req;
			return head;
		};

		const runFetchWithAuth = async (
			authForCaller: (caller: QueuedSyncRequest) => GitAuth,
		): Promise<void> => {
			if (batchController.signal.aborted || activeCallers.size === 0) return;

			const fetchRefWithDistinctCallerAuths = async (
				ref: string,
				targetRef: string,
			): Promise<void> => {
				const triedTokens = new Set<string>();
				let lastError: unknown = undefined;
				let hadError = false;
				while (true) {
					if (batchController.signal.aborted || activeCallers.size === 0) return;
					let stillNeeded = false;
					let nextCaller: QueuedSyncRequest | undefined;
					for (const req of activeCallers) {
						if (!callerNeededRefs.get(req)?.has(ref)) continue;
						stillNeeded = true;
						if (!triedTokens.has(req.auth.token)) {
							nextCaller = req;
							break;
						}
					}
					if (!stillNeeded) return;
					if (!nextCaller) {
						if (hadError) throw lastError;
						return;
					}
					triedTokens.add(nextCaller.auth.token);
					try {
						await runGit(
							["fetch", "--no-tags", "--force", head.remoteUrl, `${ref}:${targetRef}`],
							{ cwd: mirrorDir, auth: authForCaller(nextCaller), signal: batchController.signal },
						);
						return;
					} catch (refError) {
						if (batchController.signal.aborted || activeCallers.size === 0) return;
						lastError = refError;
						hadError = true;
					}
				}
			};

			if (neededRefSpecs.length === 1) {
				const { ref, targetRef } = neededRefSpecs[0]!;
				await fetchRefWithDistinctCallerAuths(ref, targetRef);
				if (batchController.signal.aborted) return;
				for (const req of [...activeCallers]) settleResolve(req);
				return;
			}

			try {
				await runGit(
					[
						"fetch",
						"--no-tags",
						"--force",
						head.remoteUrl,
						...neededRefSpecs.map(({ ref, targetRef }) => `${ref}:${targetRef}`),
					],
					{ cwd: mirrorDir, auth: authForCaller(pickActiveCaller()), signal: batchController.signal },
				);
				if (batchController.signal.aborted) return;
				for (const req of [...activeCallers]) settleResolve(req);
			} catch (error) {
				if (batchController.signal.aborted || activeCallers.size === 0) return;
				const refErrors = new Map<string, unknown>();
				for (const { ref, targetRef } of neededRefSpecs) {
					if (batchController.signal.aborted || activeCallers.size === 0) return;
					try {
						await fetchRefWithDistinctCallerAuths(ref, targetRef);
					} catch (refError) {
						if (batchController.signal.aborted || activeCallers.size === 0) return;
						refErrors.set(ref, refError);
					}
				}
				if (batchController.signal.aborted) return;
				for (const req of [...activeCallers]) {
					const needed = callerNeededRefs.get(req);
					let firstError: unknown = undefined;
					let hasError = false;
					if (needed) {
						for (const ref of needed) {
							if (refErrors.has(ref)) {
								firstError = refErrors.get(ref);
								hasError = true;
								break;
							}
						}
					}
					if (hasError) {
						settleReject(req, firstError ?? error);
					} else {
						settleResolve(req);
					}
				}
			}
		};

		if (activeCallers.size === 1) {
			await runFetchWithAuth((caller) => caller.auth);
		} else {
			// Coalesced batches own a dedicated askpass script so an individual caller
			// aborting and cleaning up its own withGitAskpass file cannot break the shared fetch.
			await withGitAskpass((sharedAskpassPath) =>
				runFetchWithAuth((caller) => ({
					token: caller.auth.token,
					askpassPath: sharedAskpassPath,
				})),
			);
		}
	} catch (error) {
		if (!batchController.signal.aborted) {
			for (const req of [...activeCallers]) {
				settleReject(req, error);
			}
		}
	} finally {
		for (const cleanup of abortCleanups.values()) {
			cleanup();
		}
		abortCleanups.clear();
	}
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

export interface CheckoutFromMirrorOptions {
	mirrorDir: string;
	dir: string;
	fullName: string;
	ref: string;
	/** Additional mirror refs (e.g. PR base branch) to fetch so git diff/log/blame work locally inside the checkout. */
	extraRefs?: string[] | undefined;
	detached?: boolean | undefined;
	localBranch?: string | undefined;
	remoteUrl?: string | undefined;
	signal?: AbortSignal | undefined;
}

function isAbortError(error: unknown, signal?: AbortSignal | undefined): boolean {
	return Boolean(signal?.aborted || (error instanceof Error && error.name === "AbortError"));
}

function extraRefTarget(extra: string): { srcRef: string; remoteRef: string | null } {
	const srcRef = toMirrorRef(extra);
	const branchName = extra.replace(/^refs\/heads\//, "");
	const remoteRef =
		branchName && !branchName.startsWith("refs/") ? `refs/remotes/origin/${branchName}` : null;
	return { srcRef, remoteRef };
}

async function removeCopiedMirrorRefs(
	dir: string,
	signal?: AbortSignal | undefined,
): Promise<void> {
	const existing = await runGit(["for-each-ref", "--format=%(refname)"], { cwd: dir, signal });
	const refs = existing.stdout
		.trim()
		.split("\n")
		.filter((ref) => ref.length > 0);
	for (const ref of refs) {
		await runGit(["update-ref", "--no-deref", "-d", ref], { cwd: dir, signal });
	}
}

async function hasCommitObject(
	dir: string,
	sha: string,
	signal?: AbortSignal | undefined,
): Promise<boolean> {
	const check = await runGit(["cat-file", "-e", `${sha}^{commit}`], {
		cwd: dir,
		signal,
		allowFailure: true,
	});
	if (signal?.aborted) throw abortError(signal);
	return check.code === 0;
}

async function checkoutFromMirrorWithFetch(
	options: CheckoutFromMirrorOptions,
	mirrorRef: string,
): Promise<void> {
	await initRepoWithOrigin(
		options.dir,
		options.remoteUrl ?? repositoryUrl(options.fullName),
		options.signal,
	);
	for (const extra of options.extraRefs ?? []) {
		const { srcRef, remoteRef } = extraRefTarget(extra);
		const refspec = remoteRef ? `+${srcRef}:${remoteRef}` : srcRef;
		await runGit(["fetch", "--no-tags", options.mirrorDir, refspec], {
			cwd: options.dir,
			signal: options.signal,
		});
	}
	await runGit(["fetch", "--no-tags", options.mirrorDir, mirrorRef], {
		cwd: options.dir,
		signal: options.signal,
	});
	await checkoutFetchHead(options);
}

export async function checkoutFromMirror(options: CheckoutFromMirrorOptions): Promise<void> {
	assertSafeGitRef(options.ref);
	for (const extra of options.extraRefs ?? []) {
		assertSafeGitRef(extra);
	}
	assertCheckoutBranch(options);
	if (options.signal?.aborted) throw abortError(options.signal);

	const mirrorRef = toMirrorRef(options.ref);
	const resolvedMirrorDir = resolve(options.mirrorDir);
	const resolvedDir = resolve(options.dir);
	const remoteUrl = options.remoteUrl ?? repositoryUrl(options.fullName);

	// Only use local hardlink clones for detached (read-only review) checkouts.
	// Writable work checkouts (!options.detached) run in a read-write sandbox and must not share
	// object inodes with the persistent host mirror. Pre-existing directories are also preserved
	// via git init + fetch instead of attempting git clone into them.
	if (!options.detached || (await pathExists(resolvedDir))) {
		await checkoutFromMirrorWithFetch(options, mirrorRef);
		return;
	}

	await mkdir(dirname(resolvedDir), { recursive: true });
	try {
		await runGit(
			["clone", "--local", "--no-checkout", "--no-tags", "-q", "--", resolvedMirrorDir, resolvedDir],
			{ cwd: dirname(resolvedDir), signal: options.signal },
		);
	} catch (error) {
		await rm(resolvedDir, { recursive: true, force: true });
		if (isAbortError(error, options.signal)) {
			throw options.signal?.aborted ? abortError(options.signal) : error;
		}
		await checkoutFromMirrorWithFetch(options, mirrorRef);
		return;
	}

	const runInCheckout = (args: string[], allowFailure?: boolean) =>
		runGit(args, { cwd: resolvedDir, signal: options.signal, allowFailure });

	await runInCheckout(["remote", "set-url", "origin", remoteUrl]);
	await removeCopiedMirrorRefs(resolvedDir, options.signal);

	const extraTargets = (options.extraRefs ?? []).map((extra) => extraRefTarget(extra));
	const refsToResolve = [mirrorRef, ...extraTargets.map((entry) => entry.srcRef)];
	const resolved = await runGit(
		["rev-parse", ...refsToResolve.map((ref) => `${ref}^{commit}`)],
		{ cwd: resolvedMirrorDir, signal: options.signal },
	);
	const resolvedShas = resolved.stdout
		.trim()
		.split("\n")
		.filter((line) => line.length > 0);
	if (resolvedShas.length !== refsToResolve.length) {
		throw new GitError(`Failed to resolve mirror refs in ${options.mirrorDir}`);
	}
	const targetSha = resolvedShas[0]!;

	const allPresentCheck = await runInCheckout(
		["rev-parse", ...resolvedShas.map((sha) => `${sha}^{commit}`)],
		true,
	);
	if (options.signal?.aborted) throw abortError(options.signal);
	const allObjectsPresent = allPresentCheck.code === 0;

	for (let i = 0; i < extraTargets.length; i++) {
		const entry = extraTargets[i]!;
		const extraSha = resolvedShas[i + 1]!;
		const hasExtra =
			allObjectsPresent || (await hasCommitObject(resolvedDir, extraSha, options.signal));
		if (!hasExtra) {
			const refspec = entry.remoteRef ? `+${entry.srcRef}:${entry.remoteRef}` : entry.srcRef;
			await runInCheckout(["fetch", "--no-tags", resolvedMirrorDir, refspec]);
		} else if (entry.remoteRef) {
			await runInCheckout(["update-ref", entry.remoteRef, extraSha]);
		}
	}

	const hasTarget =
		allObjectsPresent || (await hasCommitObject(resolvedDir, targetSha, options.signal));
	let checkoutTarget = targetSha;
	if (!hasTarget) {
		await runInCheckout(["fetch", "--no-tags", resolvedMirrorDir, mirrorRef]);
		checkoutTarget = "FETCH_HEAD";
	}

	await runInCheckout(["checkout", "-q", "--detach", checkoutTarget]);
	await addLocalExclude(resolvedDir);
}
