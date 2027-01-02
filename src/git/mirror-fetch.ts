import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { abortError } from "../abort-error.ts";
import { runGit, type GitAuth } from "./exec.ts";
import { withGitAskpass } from "./safety.ts";

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/i;

export type RefSpec = { ref: string; targetRef: string };
type SyncedRefCandidate = { ref: string; targetRef: string; expectedSha: string };

export interface QueuedSyncRequest {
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

export function toMirrorRef(ref: string): string {
	// Deterministic local mirror ref so concurrent checkouts never race on FETCH_HEAD.
	const safeLocal = ref.replace(/[^A-Za-z0-9/_.-]/g, "_").replace(/^\/+/, "");
	return safeLocal.startsWith("refs/") ? safeLocal : `refs/pig-mirror/${safeLocal}`;
}

export async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

function collectSyncedRefCandidates(refSpecs: RefSpec[], activeCallers: ReadonlySet<QueuedSyncRequest>): SyncedRefCandidate[] {
	const candidates: SyncedRefCandidate[] = [];
	for (const { ref, targetRef } of refSpecs) {
		let agreedSha: string | undefined;
		let allMatch = true;
		for (const req of activeCallers) {
			if (!req.refSpecs.some((spec) => spec.ref === ref)) continue;
			const expected = req.expectedCommits?.[ref];
			const normalized = expected && FULL_COMMIT_SHA_RE.test(expected) ? expected.toLowerCase() : undefined;
			if (!normalized || (agreedSha !== undefined && agreedSha !== normalized)) {
				allMatch = false;
				break;
			}
			agreedSha = normalized;
		}
		if (allMatch && agreedSha !== undefined) candidates.push({ ref, targetRef, expectedSha: agreedSha });
	}
	return candidates;
}

function matchBatchedRevParse(stdout: string, candidates: SyncedRefCandidate[]): Set<string> | null {
	const lines = stdout.trim().split("\n").filter((line) => line.length > 0);
	if (lines.length !== candidates.length) return null;
	const synced = new Set<string>();
	for (let i = 0; i < candidates.length; i++) {
		if (lines[i]!.toLowerCase() === candidates[i]!.expectedSha) synced.add(candidates[i]!.ref);
	}
	return synced;
}

async function probeSyncedMirrorRefs(mirrorDir: string, candidates: SyncedRefCandidate[], signal: AbortSignal): Promise<Set<string>> {
	const synced = new Set<string>();
	if (candidates.length === 0 || signal.aborted) return synced;

	const batched = await runGit(["rev-parse", ...candidates.map((c) => `${c.targetRef}^{commit}`)], { cwd: mirrorDir, signal, allowFailure: true });
	if (signal.aborted) return synced;
	if (batched.code === 0) {
		const matched = matchBatchedRevParse(batched.stdout, candidates);
		if (matched) return matched;
	}
	if (candidates.length === 1) return synced;

	for (const candidate of candidates) {
		if (signal.aborted) break;
		const single = await runGit(["rev-parse", "--verify", "--quiet", `${candidate.targetRef}^{commit}`], { cwd: mirrorDir, signal, allowFailure: true });
		if (signal.aborted) break;
		if (single.code === 0 && single.stdout.trim().toLowerCase() === candidate.expectedSha) synced.add(candidate.ref);
	}
	return synced;
}

class SyncBatchSession {
	readonly mirrorDir: string;
	readonly remoteUrl: string;
	readonly batchController = new AbortController();
	readonly activeCallers = new Set<QueuedSyncRequest>();
	readonly callerNeededRefs = new Map<QueuedSyncRequest, Set<string>>();
	private readonly abortCleanups = new Map<QueuedSyncRequest, () => void>();

	constructor(mirrorDir: string, batch: QueuedSyncRequest[]) {
		this.mirrorDir = mirrorDir;
		this.remoteUrl = batch[0]!.remoteUrl;
		for (const req of batch) {
			if (req.settled) continue;
			if (req.signal?.aborted) { this.settle(req, { error: abortError(req.signal) }); continue; }
			this.activeCallers.add(req);
			if (req.signal) this.attachAbortListener(req, req.signal);
		}
	}

	get signal(): AbortSignal { return this.batchController.signal; }
	isCancelled(): boolean { return this.batchController.signal.aborted || this.activeCallers.size === 0; }
	settleAll(failure?: { error: unknown }): void { for (const req of [...this.activeCallers]) this.settle(req, failure); }
	pickActiveCaller(fallback: QueuedSyncRequest): QueuedSyncRequest { return this.activeCallers.values().next().value ?? fallback; }

	settle(req: QueuedSyncRequest, failure?: { error: unknown }): void {
		if (req.settled) return;
		req.settled = true;
		this.activeCallers.delete(req);
		this.abortCleanups.get(req)?.();
		this.abortCleanups.delete(req);
		if (failure) req.reject(failure.error);
		else req.resolve();
	}

	cleanup(): void {
		for (const cleanup of this.abortCleanups.values()) cleanup();
		this.abortCleanups.clear();
	}

	private attachAbortListener(req: QueuedSyncRequest, signal: AbortSignal): void {
		const onAbort = () => {
			if (req.settled) return;
			this.settle(req, { error: abortError(signal) });
			if (this.activeCallers.size === 0 && !this.signal.aborted) this.batchController.abort(abortError(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		this.abortCleanups.set(req, () => signal.removeEventListener("abort", onAbort));
	}
}

function findNextCallerForRef(session: SyncBatchSession, ref: string, triedTokens: ReadonlySet<string>) {
	let stillNeeded = false;
	for (const req of session.activeCallers) {
		if (!session.callerNeededRefs.get(req)?.has(ref)) continue;
		stillNeeded = true;
		if (!triedTokens.has(req.auth.token)) return { stillNeeded: true, nextCaller: req };
	}
	return { stillNeeded, nextCaller: undefined };
}

async function fetchRefWithDistinctCallerAuths(
	session: SyncBatchSession,
	ref: string,
	targetRef: string,
	authForCaller: (caller: QueuedSyncRequest) => GitAuth,
): Promise<void> {
	const triedTokens = new Set<string>();
	let lastFailure: { error: unknown } | undefined;
	while (!session.isCancelled()) {
		const { stillNeeded, nextCaller } = findNextCallerForRef(session, ref, triedTokens);
		if (!stillNeeded) return;
		if (!nextCaller) { if (lastFailure) throw lastFailure.error; return; }
		triedTokens.add(nextCaller.auth.token);
		try {
			await runGit(["fetch", "--no-tags", "--force", session.remoteUrl, `${ref}:${targetRef}`], { cwd: session.mirrorDir, auth: authForCaller(nextCaller), signal: session.signal });
			return;
		} catch (refError) {
			if (session.isCancelled()) return;
			lastFailure = { error: refError };
		}
	}
}

function settleBatchAfterFallback(session: SyncBatchSession, refErrors: ReadonlyMap<string, unknown>, fallbackError: unknown): void {
	for (const req of [...session.activeCallers]) {
		const needed = session.callerNeededRefs.get(req);
		const failedRef = needed ? [...needed].find((ref) => refErrors.has(ref)) : undefined;
		if (failedRef !== undefined) session.settle(req, { error: refErrors.get(failedRef) ?? fallbackError });
		else session.settle(req);
	}
}

async function runFetchWithAuth(
	session: SyncBatchSession,
	neededRefSpecs: RefSpec[],
	head: QueuedSyncRequest,
	authForCaller: (caller: QueuedSyncRequest) => GitAuth,
): Promise<void> {
	if (session.isCancelled()) return;
	if (neededRefSpecs.length === 1) {
		const { ref, targetRef } = neededRefSpecs[0]!;
		await fetchRefWithDistinctCallerAuths(session, ref, targetRef, authForCaller);
		if (!session.signal.aborted) session.settleAll();
		return;
	}

	try {
		await runGit(
			["fetch", "--no-tags", "--force", session.remoteUrl, ...neededRefSpecs.map(({ ref, targetRef }) => `${ref}:${targetRef}`)],
			{ cwd: session.mirrorDir, auth: authForCaller(session.pickActiveCaller(head)), signal: session.signal },
		);
		if (!session.signal.aborted) session.settleAll();
	} catch (error) {
		if (session.isCancelled()) return;
		const refErrors = new Map<string, unknown>();
		for (const { ref, targetRef } of neededRefSpecs) {
			if (session.isCancelled()) return;
			try {
				await fetchRefWithDistinctCallerAuths(session, ref, targetRef, authForCaller);
			} catch (refError) {
				if (session.isCancelled()) return;
				refErrors.set(ref, refError);
			}
		}
		if (!session.signal.aborted) settleBatchAfterFallback(session, refErrors, error);
	}
}

function collectMergedRefSpecs(activeCallers: ReadonlySet<QueuedSyncRequest>): RefSpec[] {
	const byRef = new Map<string, RefSpec>();
	for (const req of activeCallers) {
		for (const spec of req.refSpecs) {
			if (!byRef.has(spec.ref)) byRef.set(spec.ref, spec);
		}
	}
	return [...byRef.values()];
}

function collectNeededRefSpecs(session: SyncBatchSession, mergedRefSpecs: RefSpec[], syncedRefs: ReadonlySet<string>): RefSpec[] {
	for (const req of [...session.activeCallers]) {
		const needed = new Set(req.refSpecs.filter(({ ref }) => !syncedRefs.has(ref)).map(({ ref }) => ref));
		if (needed.size === 0) session.settle(req);
		else session.callerNeededRefs.set(req, needed);
	}
	if (session.isCancelled()) return [];
	return mergedRefSpecs.filter(({ ref }) => [...session.activeCallers].some((req) => session.callerNeededRefs.get(req)?.has(ref)));
}

async function fetchCollidingHead(session: SyncBatchSession, head: QueuedSyncRequest): Promise<void> {
	if (!session.activeCallers.has(head)) return;
	for (const { ref, targetRef } of head.refSpecs) {
		if (session.signal.aborted || !session.activeCallers.has(head)) return;
		await runGit(["fetch", "--no-tags", "--force", head.remoteUrl, `${ref}:${targetRef}`], { cwd: session.mirrorDir, auth: head.auth, signal: session.signal });
	}
	session.settle(head);
}

async function ensureMirrorInitialized(session: SyncBatchSession): Promise<boolean> {
	const hadMirrorHead = await pathExists(join(session.mirrorDir, "HEAD"));
	if (session.isCancelled() || hadMirrorHead) return hadMirrorHead;
	await mkdir(session.mirrorDir, { recursive: true });
	await runGit(["init", "--bare", "-q"], { cwd: session.mirrorDir, signal: session.signal });
	return false;
}

export async function executeMirrorSyncBatch(mirrorDir: string, batch: QueuedSyncRequest[]): Promise<void> {
	const session = new SyncBatchSession(mirrorDir, batch);
	if (session.isCancelled()) return;

	try {
		const hadMirrorHead = await ensureMirrorInitialized(session);
		if (session.isCancelled()) return;

		const head = batch[0]!;
		if (head.hasTargetCollision) return await fetchCollidingHead(session, head);

		const mergedRefSpecs = collectMergedRefSpecs(session.activeCallers);
		const syncedRefs =
			hadMirrorHead && mergedRefSpecs.length > 0
				? await probeSyncedMirrorRefs(mirrorDir, collectSyncedRefCandidates(mergedRefSpecs, session.activeCallers), session.signal)
				: new Set<string>();
		if (session.isCancelled()) return;

		const neededRefSpecs = collectNeededRefSpecs(session, mergedRefSpecs, syncedRefs);
		if (session.isCancelled()) return;
		if (neededRefSpecs.length === 0) return session.settleAll();

		if (session.activeCallers.size === 1) {
			await runFetchWithAuth(session, neededRefSpecs, head, (caller) => caller.auth);
		} else {
			// Coalesced batches own a dedicated askpass script so an individual caller
			// aborting and cleaning up its own withGitAskpass file cannot break the shared fetch.
			await withGitAskpass((sharedAskpassPath) =>
				runFetchWithAuth(session, neededRefSpecs, head, (caller) => ({ token: caller.auth.token, askpassPath: sharedAskpassPath })),
			);
		}
	} catch (error) {
		if (!session.signal.aborted) session.settleAll({ error });
	} finally {
		session.cleanup();
	}
}
