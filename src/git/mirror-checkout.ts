import { mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { abortError } from "../abort-error.ts";
import { GitError, runGit } from "./exec.ts";
import { pathExists, toMirrorRef } from "./mirror-fetch.ts";
import { assertSafeGitRef } from "./safety.ts";
import {
	addLocalExclude,
	assertCheckoutBranch,
	checkoutFetchHead,
	initRepoWithOrigin,
	repositoryUrl,
} from "./worktree.ts";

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

interface ExtraRefTarget {
	srcRef: string;
	remoteRef: string | null;
}

function isAbortError(error: unknown, signal?: AbortSignal | undefined): boolean {
	return Boolean(signal?.aborted || (error instanceof Error && error.name === "AbortError"));
}

function extraRefTarget(extra: string): ExtraRefTarget {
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

async function cloneMirrorHardlinked(
	resolvedMirrorDir: string,
	resolvedDir: string,
	signal?: AbortSignal | undefined,
): Promise<boolean> {
	await mkdir(dirname(resolvedDir), { recursive: true });
	try {
		await runGit(
			["clone", "--local", "--no-checkout", "--no-tags", "-q", "--", resolvedMirrorDir, resolvedDir],
			{ cwd: dirname(resolvedDir), signal },
		);
		return true;
	} catch (error) {
		await rm(resolvedDir, { recursive: true, force: true });
		if (isAbortError(error, signal)) {
			throw signal?.aborted ? abortError(signal) : error;
		}
		return false;
	}
}

async function resolveMirrorRefShas(
	resolvedMirrorDir: string,
	displayMirrorDir: string,
	mirrorRef: string,
	extraTargets: ExtraRefTarget[],
	signal?: AbortSignal | undefined,
): Promise<{ targetSha: string; extraShas: string[] }> {
	const refsToResolve = [mirrorRef, ...extraTargets.map((entry) => entry.srcRef)];
	const resolved = await runGit(
		["rev-parse", ...refsToResolve.map((ref) => `${ref}^{commit}`)],
		{ cwd: resolvedMirrorDir, signal },
	);
	const resolvedShas = resolved.stdout
		.trim()
		.split("\n")
		.filter((line) => line.length > 0);
	if (resolvedShas.length !== refsToResolve.length) {
		throw new GitError(`Failed to resolve mirror refs in ${displayMirrorDir}`);
	}
	return { targetSha: resolvedShas[0]!, extraShas: resolvedShas.slice(1) };
}

async function hydrateCheckoutObjects(
	resolvedMirrorDir: string,
	resolvedDir: string,
	mirrorRef: string,
	targetSha: string,
	extraTargets: ExtraRefTarget[],
	extraShas: string[],
	signal?: AbortSignal | undefined,
): Promise<string> {
	const allShas = [targetSha, ...extraShas];
	const allPresentCheck = await runGit(
		["rev-parse", ...allShas.map((sha) => `${sha}^{commit}`)],
		{ cwd: resolvedDir, signal, allowFailure: true },
	);
	if (signal?.aborted) throw abortError(signal);
	const allObjectsPresent = allPresentCheck.code === 0;

	for (let i = 0; i < extraTargets.length; i++) {
		const entry = extraTargets[i]!;
		const extraSha = extraShas[i]!;
		const hasExtra =
			allObjectsPresent || (await hasCommitObject(resolvedDir, extraSha, signal));
		if (!hasExtra) {
			const refspec = entry.remoteRef ? `+${entry.srcRef}:${entry.remoteRef}` : entry.srcRef;
			await runGit(["fetch", "--no-tags", resolvedMirrorDir, refspec], {
				cwd: resolvedDir,
				signal,
			});
		} else if (entry.remoteRef) {
			await runGit(["update-ref", entry.remoteRef, extraSha], { cwd: resolvedDir, signal });
		}
	}

	const hasTarget = allObjectsPresent || (await hasCommitObject(resolvedDir, targetSha, signal));
	if (!hasTarget) {
		await runGit(["fetch", "--no-tags", resolvedMirrorDir, mirrorRef], {
			cwd: resolvedDir,
			signal,
		});
		return "FETCH_HEAD";
	}
	return targetSha;
}

async function finishDetachedCheckout(
	resolvedDir: string,
	checkoutTarget: string,
	signal?: AbortSignal | undefined,
): Promise<void> {
	await runGit(["checkout", "-q", "--detach", checkoutTarget], { cwd: resolvedDir, signal });
	await addLocalExclude(resolvedDir);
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

	const cloned = await cloneMirrorHardlinked(resolvedMirrorDir, resolvedDir, options.signal);
	if (!cloned) {
		await checkoutFromMirrorWithFetch(options, mirrorRef);
		return;
	}

	await runGit(["remote", "set-url", "origin", remoteUrl], {
		cwd: resolvedDir,
		signal: options.signal,
	});
	await removeCopiedMirrorRefs(resolvedDir, options.signal);

	const extraTargets = (options.extraRefs ?? []).map((extra) => extraRefTarget(extra));
	const { targetSha, extraShas } = await resolveMirrorRefShas(
		resolvedMirrorDir,
		options.mirrorDir,
		mirrorRef,
		extraTargets,
		options.signal,
	);
	const checkoutTarget = await hydrateCheckoutObjects(
		resolvedMirrorDir,
		resolvedDir,
		mirrorRef,
		targetSha,
		extraTargets,
		extraShas,
		options.signal,
	);
	await finishDetachedCheckout(resolvedDir, checkoutTarget, options.signal);
}
