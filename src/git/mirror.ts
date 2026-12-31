import { access, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { abortError } from "../abort-error.ts";
import { GitError, runGit, type GitAuth } from "./exec.ts";
import { assertSafeGitRef } from "./safety.ts";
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

export async function syncRepoMirror(options: {
	mirrorDir: string;
	remoteUrl: string;
	refs: string[];
	auth: GitAuth;
	signal?: AbortSignal | undefined;
}): Promise<void> {
	for (const ref of options.refs) {
		assertSafeGitRef(ref);
	}
	const uniqueRefs = [...new Set(options.refs)];
	await withMirrorLock(
		options.mirrorDir,
		async () => {
			if (!(await pathExists(join(options.mirrorDir, "HEAD")))) {
				await mkdir(options.mirrorDir, { recursive: true });
				await runGit(["init", "--bare", "-q"], { cwd: options.mirrorDir, signal: options.signal });
			}
			if (uniqueRefs.length === 0) return;

			const refSpecs = uniqueRefs.map((ref) => ({ ref, targetRef: toMirrorRef(ref) }));
			const hasTargetCollision =
				new Set(refSpecs.map((entry) => entry.targetRef)).size !== refSpecs.length;
			const fetchOptions = { cwd: options.mirrorDir, auth: options.auth, signal: options.signal };
			const fetchSequential = async (): Promise<void> => {
				for (const { ref, targetRef } of refSpecs) {
					await runGit(
						["fetch", "--no-tags", "--force", options.remoteUrl, `${ref}:${targetRef}`],
						fetchOptions,
					);
				}
			};
			if (refSpecs.length === 1 || hasTargetCollision) {
				await fetchSequential();
				return;
			}
			try {
				await runGit(
					[
						"fetch",
						"--no-tags",
						"--force",
						options.remoteUrl,
						...refSpecs.map(({ ref, targetRef }) => `${ref}:${targetRef}`),
					],
					fetchOptions,
				);
			} catch (error) {
				if (options.signal?.aborted) throw error;
				await fetchSequential();
			}
		},
		options.signal,
	);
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
