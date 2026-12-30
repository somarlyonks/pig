import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { assertSafeCheckoutParents, removeCheckoutPath } from "./checkout-path.ts";
import { isSafeRepositoryPath } from "./diff.ts";

const execFileAsync = promisify(execFile);

export class GitError extends Error {
	readonly stderr: string;

	constructor(message: string, stderr = "") {
		super(message);
		this.name = "GitError";
		this.stderr = stderr;
	}
}

export class DiffTooLargeError extends Error {
	readonly maxBytes: number;
	readonly receivedBytes: number;

	constructor(maxBytes: number, receivedBytes: number) {
		super(`Git diff exceeded maximum size of ${maxBytes} bytes (read ${receivedBytes} bytes)`);
		this.name = "DiffTooLargeError";
		this.maxBytes = maxBytes;
		this.receivedBytes = receivedBytes;
	}
}

export interface GitAuth {
	token: string;
	askpassPath: string;
}

export interface GitRunOptions {
	cwd: string;
	auth?: GitAuth;
	signal?: AbortSignal | undefined;
	timeoutMs?: number;
	allowFailure?: boolean;
}

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

const GIT_ENV_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"SYSTEMROOT",
	"COMSPEC",
	"PATHEXT",
];

function gitEnvironment(auth: GitAuth | undefined): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = {};
	for (const key of GIT_ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined) environment[key] = value;
	}
	environment.GIT_TERMINAL_PROMPT = "0";
	environment.GIT_CONFIG_NOSYSTEM = "1";
	environment.GIT_CONFIG_GLOBAL = "/dev/null";
	environment.GIT_PAGER = "cat";
	if (auth) {
		environment.GIT_ASKPASS = auth.askpassPath;
		environment.PIG_GIT_TOKEN = auth.token;
		environment.GCM_INTERACTIVE = "never";
	}
	return environment;
}

const GIT_READONLY_FLAGS = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"credential.helper=",
];

const DEFAULT_GIT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_STREAM_STDERR_BYTES = 64 * 1024;
const SIGKILL_FALLBACK_MS = 1_000;

export async function runGit(args: string[], options: GitRunOptions): Promise<GitResult> {
	try {
		const result = await execFileAsync(
			"git",
			[...GIT_READONLY_FLAGS, ...args],
			{
				cwd: options.cwd,
				env: gitEnvironment(options.auth),
				timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
				maxBuffer: 32 * 1024 * 1024,
				...(options.signal ? { signal: options.signal } : {}),
			},
		);
		return { code: 0, stdout: result.stdout, stderr: result.stderr };
	} catch (error) {
		const candidate = error as {
			code?: number | string;
			stderr?: string;
			message?: string;
			signal?: string;
		};
		const stderr = candidate.stderr ?? "";
		const result: GitResult = {
			code: typeof candidate.code === "number" ? candidate.code : 1,
			stdout: "",
			stderr,
		};
		if (options.allowFailure) {
			return result;
		}
		const detail = stderr.trim() || candidate.message || "unknown git failure";
		throw new GitError(
			`git ${args[0] ?? "command"} failed: ${detail.slice(0, 5000)}`,
			stderr,
		);
	}
}

interface StreamGitOptions {
	cwd: string;
	auth?: GitAuth | undefined;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
	allowFailure?: boolean | undefined;
	onStdoutChunk: (chunk: Buffer, stop: () => void) => void;
}

interface StreamGitResult {
	code: number;
	stderr: string;
	stoppedEarly: boolean;
}

async function streamGitStdout(
	args: string[],
	options: StreamGitOptions,
): Promise<StreamGitResult> {
	if (options.signal?.aborted) {
		throw abortError(options.signal);
	}

	const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

	return await new Promise<StreamGitResult>((resolvePromise, rejectPromise) => {
		const child = spawn("git", [...GIT_READONLY_FLAGS, ...args], {
			cwd: options.cwd,
			env: gitEnvironment(options.auth),
			stdio: ["ignore", "pipe", "pipe"],
		});

		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;
		let settled = false;
		let stoppedEarly = false;
		let timedOut = false;
		let aborted = false;
		let callbackError: unknown = undefined;
		let hasCallbackError = false;
		let killFallbackTimer: ReturnType<typeof setTimeout> | null = null;
		let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

		const terminateChild = (): void => {
			if (!child.stdout.destroyed) {
				child.stdout.destroy();
			}
			if (!child.stderr.destroyed) {
				child.stderr.destroy();
			}
			if (child.exitCode === null && child.signalCode === null) {
				try {
					child.kill("SIGTERM");
				} catch {
					// Ignore races where the child exited right before kill.
				}
				if (killFallbackTimer === null) {
					killFallbackTimer = setTimeout(() => {
						if (child.exitCode === null && child.signalCode === null) {
							try {
								child.kill("SIGKILL");
							} catch {
								// Ignore if already exited.
							}
						}
					}, SIGKILL_FALLBACK_MS);
					killFallbackTimer.unref();
				}
			}
		};

		const cleanup = (): void => {
			if (timeoutTimer !== null) {
				clearTimeout(timeoutTimer);
				timeoutTimer = null;
			}
			if (killFallbackTimer !== null) {
				clearTimeout(killFallbackTimer);
				killFallbackTimer = null;
			}
			options.signal?.removeEventListener("abort", onAbort);
		};

		const readStderr = (): string =>
			stderrChunks.length > 0 ? Buffer.concat(stderrChunks, stderrBytes).toString("utf8") : "";

		const stop = (): void => {
			if (stoppedEarly) return;
			stoppedEarly = true;
			terminateChild();
		};

		const onAbort = (): void => {
			if (settled || stoppedEarly || aborted) return;
			aborted = true;
			terminateChild();
		};

		if (options.signal) {
			options.signal.addEventListener("abort", onAbort, { once: true });
		}

		if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
			timeoutTimer = setTimeout(() => {
				if (settled || stoppedEarly || aborted || timedOut) return;
				timedOut = true;
				terminateChild();
			}, timeoutMs);
			timeoutTimer.unref();
		}

		child.stdout.on("error", () => {
			// Expected when destroying stdout during early termination, abort, or timeout.
		});
		child.stderr.on("error", () => {
			// Expected when destroying stderr during early termination, abort, or timeout.
		});

		child.stdout.on("data", (chunk: Buffer) => {
			if (stoppedEarly || aborted || timedOut || hasCallbackError) {
				return;
			}
			try {
				options.onStdoutChunk(chunk, stop);
			} catch (error) {
				hasCallbackError = true;
				callbackError = error;
				stop();
			}
		});

		child.stderr.on("data", (chunk: Buffer) => {
			if (stoppedEarly || stderrBytes >= MAX_STREAM_STDERR_BYTES) {
				return;
			}
			const remaining = MAX_STREAM_STDERR_BYTES - stderrBytes;
			const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			stderrChunks.push(slice);
			stderrBytes += slice.length;
		});

		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (aborted) {
				rejectPromise(abortError(options.signal!));
				return;
			}
			if (hasCallbackError) {
				rejectPromise(callbackError);
				return;
			}
			if (timedOut) {
				rejectPromise(
					new GitError(`git ${args[0] ?? "command"} timed out after ${timeoutMs}ms`, readStderr()),
				);
				return;
			}
			if (stoppedEarly) {
				resolvePromise({ code: 0, stderr: readStderr(), stoppedEarly: true });
				return;
			}
			const stderr = readStderr();
			if (options.allowFailure) {
				resolvePromise({ code: 1, stderr, stoppedEarly: false });
				return;
			}
			const detail = stderr.trim() || error.message || "unknown git failure";
			rejectPromise(
				new GitError(`git ${args[0] ?? "command"} failed: ${detail.slice(0, 5000)}`, stderr),
			);
		});

		child.on("close", (code, signal) => {
			if (settled) return;
			settled = true;
			cleanup();
			const stderr = readStderr();
			if (aborted) {
				rejectPromise(abortError(options.signal!));
				return;
			}
			if (hasCallbackError) {
				rejectPromise(callbackError);
				return;
			}
			if (timedOut) {
				rejectPromise(
					new GitError(`git ${args[0] ?? "command"} timed out after ${timeoutMs}ms`, stderr),
				);
				return;
			}
			if (stoppedEarly) {
				resolvePromise({ code: 0, stderr, stoppedEarly: true });
				return;
			}
			if (code === 0) {
				resolvePromise({ code: 0, stderr, stoppedEarly: false });
				return;
			}
			if (options.allowFailure) {
				resolvePromise({ code: code ?? 1, stderr, stoppedEarly: false });
				return;
			}
			const detail =
				stderr.trim() ||
				(signal ? `terminated by signal ${signal}` : `exited with code ${code ?? 1}`);
			rejectPromise(
				new GitError(`git ${args[0] ?? "command"} failed: ${detail.slice(0, 5000)}`, stderr),
			);
		});
	});
}

export async function withGitAskpass<T>(
	operation: (askpassPath: string) => Promise<T>,
): Promise<T> {
	const directory = mkdtempSync(join(tmpdir(), "pig-askpass-"));
	const askpassPath = join(directory, `${randomUUID()}.sh`);
	writeFileSync(
		askpassPath,
		`#!/bin/sh
case "$1" in
  Username*) printf '%s\\n' "x-access-token" ;;
  *) printf '%s\\n' "$PIG_GIT_TOKEN" ;;
esac
`,
		{ mode: 0o700 },
	);
	try {
		return await operation(askpassPath);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export function assertSafeGitRef(ref: string): void {
	if (
		ref.length === 0 ||
		ref.startsWith("-") ||
		ref.includes("..") ||
		ref.includes("@{") ||
		ref.includes("\\") ||
		ref.includes(" ") ||
		/[\u0000-\u001f\u007f~^:?*[\]]/.test(ref)
	) {
		throw new Error(`Unsafe git reference: ${ref}`);
	}
}

export function repositoryUrl(fullName: string): string {
	return `https://github.com/${fullName}.git`;
}

function addLocalExclude(repoDir: string): void {
	const excludePath = join(repoDir, ".git", "info", "exclude");
	mkdirSync(dirname(excludePath), { recursive: true });
	const current = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
	if (!current.includes(".pig/")) {
		appendFileSync(excludePath, `${current.endsWith("\n") || current === "" ? "" : "\n"}.pig/\n`);
	}
}

export interface PrepareRepositoryOptions {
	dir: string;
	fullName: string;
	ref: string;
	auth: GitAuth;
	signal?: AbortSignal;
	detached?: boolean;
	localBranch?: string;
	depth?: number;
	remoteUrl?: string | undefined;
}

export async function prepareRepository(options: PrepareRepositoryOptions): Promise<void> {
	assertSafeGitRef(options.ref);
	if (!options.detached) {
		if (!options.localBranch) {
			throw new Error("localBranch is required when checking out a branch");
		}
		assertSafeGitRef(options.localBranch);
	}
	mkdirSync(options.dir, { recursive: true });
	await runGit(["init", "-q"], { cwd: options.dir, signal: options.signal });
	await runGit(["remote", "add", "origin", options.remoteUrl ?? repositoryUrl(options.fullName)], {
		cwd: options.dir,
		signal: options.signal,
	});
	await runGit(
		["fetch", "--no-tags", "--depth", String(options.depth ?? 30), "origin", options.ref],
		{ cwd: options.dir, auth: options.auth, signal: options.signal },
	);
	if (options.detached) {
		await runGit(["checkout", "-q", "--detach", "FETCH_HEAD"], {
			cwd: options.dir,
			signal: options.signal,
		});
	} else {
		await runGit(["checkout", "-q", "-B", options.localBranch!, "FETCH_HEAD"], {
			cwd: options.dir,
			signal: options.signal,
		});
	}
	addLocalExclude(options.dir);
}

export function resetLocalGitConfig(cwd: string, fullName: string): void {
	const realRoot = realpathSync(cwd);
	const rootStat = lstatSync(realRoot);
	const gitDir = resolve(realRoot, ".git");

	let gitDirStat;
	try {
		gitDirStat = lstatSync(gitDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new Error(`Refusing to reset Git config: .git directory does not exist in ${cwd}`);
		}
		throw error;
	}
	if (gitDirStat.isSymbolicLink()) {
		throw new Error("Refusing to reset Git config: .git is a symbolic link");
	}
	if (!gitDirStat.isDirectory()) {
		throw new Error("Refusing to reset Git config: .git is not a directory");
	}
	if (gitDirStat.dev !== rootStat.dev) {
		throw new Error("Refusing to reset Git config: .git is on a different filesystem");
	}

	const configPath = resolve(gitDir, "config");

	let configStat;
	try {
		configStat = lstatSync(configPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}
	if (configStat) {
		if (configStat.isSymbolicLink()) {
			throw new Error("Refusing to reset Git config: .git/config is a symbolic link");
		}
		if (!configStat.isFile()) {
			throw new Error("Refusing to reset Git config: .git/config is not a regular file");
		}
		if (configStat.nlink > 1) {
			throw new Error("Refusing to reset Git config: .git/config is hard-linked");
		}
	}

	const flags =
		constants.O_WRONLY |
		constants.O_CREAT |
		(constants.O_NOFOLLOW ?? 0) |
		(constants.O_NONBLOCK ?? 0);
	const fd = openSync(configPath, flags, 0o666);
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile()) {
			throw new Error("Refusing to reset Git config: .git/config is not a regular file");
		}
		if (opened.nlink > 1) {
			throw new Error("Refusing to reset Git config: .git/config is hard-linked");
		}
		if (opened.nlink !== 1) {
			throw new Error("Refusing to reset Git config: .git/config was unlinked");
		}
		ftruncateSync(fd, 0);
		writeFileSync(
			fd,
			`[core]
	repositoryformatversion = 0
	filemode = true
	bare = false
[remote "origin"]
	url = ${repositoryUrl(fullName)}
	fetch = +refs/heads/*:refs/remotes/origin/*
`,
		);
	} finally {
		closeSync(fd);
	}
}

export async function listChangedPaths(
	cwd: string,
	signal?: AbortSignal,
): Promise<string[]> {
	const tracked = await runGit(["diff", "--name-only", "-z", "HEAD"], { cwd, signal });
	const untracked = await runGit(["ls-files", "--others", "--exclude-standard", "-z"], {
		cwd,
		signal,
	});
	const paths = `${tracked.stdout}\0${untracked.stdout}`
		.split("\0")
		.filter((path) => path.length > 0);
	return [...new Set(paths)].sort();
}

export interface WorkflowGuardResult {
	reverted: string[];
}

export async function revertWorkflowChanges(
	cwd: string,
	changedPaths: string[],
	signal?: AbortSignal,
): Promise<WorkflowGuardResult> {
	const reverted: string[] = [];
	for (const path of changedPaths) {
		if (!path.startsWith(".github/workflows/")) {
			continue;
		}
		await assertSafeCheckoutParents(cwd, path);
		const existsAtHead = await runGit(["cat-file", "-e", `HEAD:${path}`], {
			cwd,
			signal,
			allowFailure: true,
		});
		if (existsAtHead.code === 0) {
			await runGit(["checkout", "-q", "HEAD", "--", path], { cwd, signal });
		} else {
			await runGit(["reset", "-q", "HEAD", "--", path], {
				cwd,
				signal,
				allowFailure: true,
			});
			await removeCheckoutPath(cwd, path);
		}
		reverted.push(path);
	}
	return { reverted };
}

export interface CommitOptions {
	cwd: string;
	message: string;
	name: string;
	email: string;
	signal?: AbortSignal;
}

export async function headCommit(cwd: string, signal?: AbortSignal | undefined): Promise<string> {
	const result = await runGit(["rev-parse", "HEAD"], { cwd, signal });
	return result.stdout.trim();
}

export async function resetSoftTo(
	cwd: string,
	sha: string,
	signal?: AbortSignal | undefined,
): Promise<void> {
	await runGit(["reset", "--soft", sha], { cwd, signal });
}

export async function commitAll(options: CommitOptions): Promise<string | null> {
	await runGit(["add", "-A"], { cwd: options.cwd, signal: options.signal });
	const status = await runGit(["status", "--porcelain"], {
		cwd: options.cwd,
		signal: options.signal,
	});
	if (status.stdout.trim() === "") {
		return null;
	}
	await runGit(
		[
			"-c",
			`user.name=${options.name}`,
			"-c",
			`user.email=${options.email}`,
			"commit",
			"-q",
			"-m",
			options.message,
		],
		{ cwd: options.cwd, signal: options.signal },
	);
	const head = await runGit(["rev-parse", "HEAD"], { cwd: options.cwd, signal: options.signal });
	return head.stdout.trim();
}

export async function pushBranch(options: {
	cwd: string;
	branch: string;
	force: boolean;
	remoteUrl: string;
	auth: GitAuth;
	signal?: AbortSignal;
}): Promise<void> {
	assertSafeGitRef(options.branch);
	const args = ["push", "--porcelain"];
	if (options.force) {
		args.push("--force");
	}
	args.push(options.remoteUrl, `HEAD:refs/heads/${options.branch}`);
	await runGit(args, {
		cwd: options.cwd,
		auth: options.auth,
		signal: options.signal,
		timeoutMs: 15 * 60 * 1000,
	});
}

interface MirrorLockState {
	locked: boolean;
	waiters: Array<() => void>;
}

const mirrorLocks = new Map<string, MirrorLockState>();

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) {
		return signal.reason;
	}
	const error = new Error(
		typeof signal.reason === "string" && signal.reason.length > 0
			? signal.reason
			: "The operation was aborted",
	);
	error.name = "AbortError";
	return error;
}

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
	if (signal?.aborted) {
		throw abortError(signal);
	}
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
				if (index >= 0) {
					lockState.waiters.splice(index, 1);
				}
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
		if (signal?.aborted) {
			throw abortError(signal);
		}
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

export async function syncRepoMirror(options: {
	mirrorDir: string;
	remoteUrl: string;
	refs: string[];
	auth: GitAuth;
	signal?: AbortSignal;
}): Promise<void> {
	for (const ref of options.refs) {
		assertSafeGitRef(ref);
	}
	const uniqueRefs = [...new Set(options.refs)];
	await withMirrorLock(
		options.mirrorDir,
		async () => {
			if (!existsSync(join(options.mirrorDir, "HEAD"))) {
				mkdirSync(options.mirrorDir, { recursive: true });
				await runGit(["init", "--bare", "-q"], {
					cwd: options.mirrorDir,
					signal: options.signal,
				});
			}
			if (uniqueRefs.length === 0) {
				return;
			}
			const refSpecs = uniqueRefs.map((ref) => ({
				ref,
				targetRef: toMirrorRef(ref),
			}));
			const hasTargetCollision =
				new Set(refSpecs.map((entry) => entry.targetRef)).size !== refSpecs.length;
			const fetchSequential = async (): Promise<void> => {
				for (const { ref, targetRef } of refSpecs) {
					await runGit(
						["fetch", "--no-tags", "--force", options.remoteUrl, `${ref}:${targetRef}`],
						{
							cwd: options.mirrorDir,
							auth: options.auth,
							signal: options.signal,
						},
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
					{
						cwd: options.mirrorDir,
						auth: options.auth,
						signal: options.signal,
					},
				);
			} catch (error) {
				if (options.signal?.aborted) {
					throw error;
				}
				await fetchSequential();
			}
		},
		options.signal,
	);
}

interface CheckoutFromMirrorOptions {
	mirrorDir: string;
	dir: string;
	fullName: string;
	ref: string;
	/** Additional mirror refs (e.g. PR base branch) to fetch so git diff/log/blame work locally inside the checkout. */
	extraRefs?: string[];
	detached?: boolean;
	localBranch?: string;
	remoteUrl?: string | undefined;
	signal?: AbortSignal;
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
	if (signal?.aborted) {
		throw abortError(signal);
	}
	return check.code === 0;
}

async function checkoutFromMirrorWithFetch(
	options: CheckoutFromMirrorOptions,
	mirrorRef: string,
): Promise<void> {
	mkdirSync(options.dir, { recursive: true });
	await runGit(["init", "-q"], { cwd: options.dir, signal: options.signal });
	await runGit(["remote", "add", "origin", options.remoteUrl ?? repositoryUrl(options.fullName)], {
		cwd: options.dir,
		signal: options.signal,
	});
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
	if (options.detached) {
		await runGit(["checkout", "-q", "--detach", "FETCH_HEAD"], {
			cwd: options.dir,
			signal: options.signal,
		});
	} else {
		await runGit(["checkout", "-q", "-B", options.localBranch!, "FETCH_HEAD"], {
			cwd: options.dir,
			signal: options.signal,
		});
	}
	addLocalExclude(options.dir);
}

export async function checkoutFromMirror(options: CheckoutFromMirrorOptions): Promise<void> {
	assertSafeGitRef(options.ref);
	for (const extra of options.extraRefs ?? []) {
		assertSafeGitRef(extra);
	}
	if (!options.detached) {
		if (!options.localBranch) {
			throw new Error("localBranch is required when checking out a branch");
		}
		assertSafeGitRef(options.localBranch);
	}
	if (options.signal?.aborted) {
		throw abortError(options.signal);
	}

	const mirrorRef = toMirrorRef(options.ref);
	const resolvedMirrorDir = resolve(options.mirrorDir);
	const resolvedDir = resolve(options.dir);
	const remoteUrl = options.remoteUrl ?? repositoryUrl(options.fullName);

	// Only use local hardlink clones for detached (read-only review) checkouts.
	// Writable work checkouts (!options.detached) run in a read-write sandbox and must not share
	// object inodes with the persistent host mirror. Pre-existing directories are also preserved
	// via git init + fetch instead of attempting git clone into them.
	const preexisting = existsSync(resolvedDir);
	if (!options.detached || preexisting) {
		await checkoutFromMirrorWithFetch(options, mirrorRef);
		return;
	}

	mkdirSync(dirname(resolvedDir), { recursive: true });
	try {
		await runGit(
			[
				"clone",
				"--local",
				"--no-checkout",
				"--no-tags",
				"-q",
				"--",
				resolvedMirrorDir,
				resolvedDir,
			],
			{ cwd: dirname(resolvedDir), signal: options.signal },
		);
	} catch (error) {
		if (!preexisting) {
			rmSync(resolvedDir, { recursive: true, force: true });
		}
		if (isAbortError(error, options.signal)) {
			throw options.signal?.aborted ? abortError(options.signal) : error;
		}
		await checkoutFromMirrorWithFetch(options, mirrorRef);
		return;
	}

	await runGit(["remote", "set-url", "origin", remoteUrl], {
		cwd: resolvedDir,
		signal: options.signal,
	});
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

	const allPresentCheck = await runGit(
		["rev-parse", ...resolvedShas.map((sha) => `${sha}^{commit}`)],
		{ cwd: resolvedDir, signal: options.signal, allowFailure: true },
	);
	if (options.signal?.aborted) {
		throw abortError(options.signal);
	}
	const allObjectsPresent = allPresentCheck.code === 0;

	for (let i = 0; i < extraTargets.length; i++) {
		const entry = extraTargets[i]!;
		const extraSha = resolvedShas[i + 1]!;
		const hasExtra =
			allObjectsPresent || (await hasCommitObject(resolvedDir, extraSha, options.signal));
		if (!hasExtra) {
			const refspec = entry.remoteRef ? `+${entry.srcRef}:${entry.remoteRef}` : entry.srcRef;
			await runGit(["fetch", "--no-tags", resolvedMirrorDir, refspec], {
				cwd: resolvedDir,
				signal: options.signal,
			});
		} else if (entry.remoteRef) {
			await runGit(["update-ref", entry.remoteRef, extraSha], {
				cwd: resolvedDir,
				signal: options.signal,
			});
		}
	}

	const hasTarget =
		allObjectsPresent || (await hasCommitObject(resolvedDir, targetSha, options.signal));
	let checkoutTarget = targetSha;
	if (!hasTarget) {
		await runGit(["fetch", "--no-tags", resolvedMirrorDir, mirrorRef], {
			cwd: resolvedDir,
			signal: options.signal,
		});
		checkoutTarget = "FETCH_HEAD";
	}

	await runGit(["checkout", "-q", "--detach", checkoutTarget], {
		cwd: resolvedDir,
		signal: options.signal,
	});
	addLocalExclude(resolvedDir);
}

const DEFAULT_DIFF_RANGE_MAX_BYTES = 32 * 1024 * 1024;

export async function diffRange(options: {
	cwd: string;
	base: string;
	head: string;
	maxBytes?: number | undefined;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
}): Promise<string> {
	assertSafeGitRef(options.base);
	assertSafeGitRef(options.head);
	const maxBytes = options.maxBytes ?? DEFAULT_DIFF_RANGE_MAX_BYTES;

	const runDiff = async (
		args: string[],
		allowFailure: boolean,
	): Promise<{ code: number; output: string }> => {
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		const res = await streamGitStdout(args, {
			cwd: options.cwd,
			signal: options.signal,
			timeoutMs: options.timeoutMs,
			allowFailure,
			onStdoutChunk: (chunk) => {
				totalBytes += chunk.length;
				if (totalBytes > maxBytes) {
					throw new DiffTooLargeError(maxBytes, totalBytes);
				}
				chunks.push(chunk);
			},
		});
		if (res.code !== 0) {
			return { code: res.code, output: "" };
		}
		return {
			code: 0,
			output: chunks.length > 0 ? Buffer.concat(chunks, totalBytes).toString("utf8") : "",
		};
	};

	const threeDot = await runDiff(
		["diff", "--no-color", "--no-ext-diff", `${options.base}...${options.head}`],
		true,
	);
	if (threeDot.code === 0) {
		return threeDot.output;
	}
	const twoDot = await runDiff(
		["diff", "--no-color", "--no-ext-diff", options.base, options.head],
		false,
	);
	return twoDot.output;
}

export interface ScopedDiffOptions {
	cwd: string;
	base: string;
	head: string;
	path?: string | undefined;
	commit?: string | undefined;
	statOnly?: boolean | undefined;
	contextLines?: number | undefined;
	offset?: number | undefined;
	limit?: number | undefined;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
}

export interface ScopedDiffResult {
	output: string;
	totalLines?: number;
	returnedLines: number;
	truncated: boolean;
}

const MAX_SCOPED_DIFF_CHARS = 48_000;
const DEFAULT_SCOPED_DIFF_LINES = 500;
const MAX_SCOPED_DIFF_LINES = 1_000;

/**
 * Read-only, shell-free Git diff/show query for review agents. Never executes
 * hooks, external diff drivers, or repository code.
 */
export async function diffScoped(options: ScopedDiffOptions): Promise<ScopedDiffResult> {
	assertSafeGitRef(options.base);
	assertSafeGitRef(options.head);
	const cleanedPath = options.path?.trim().replace(/^\.\//, "") || undefined;
	if (cleanedPath !== undefined && !isSafeRepositoryPath(cleanedPath)) {
		throw new Error(`Unsafe repository path: ${options.path}`);
	}
	const commit = options.commit?.trim() || undefined;
	if (commit !== undefined) {
		assertSafeGitRef(commit);
	}
	const contextLines =
		options.contextLines === undefined
			? 3
			: Math.max(0, Math.min(20, Math.floor(options.contextLines)));
	const offset = Math.max(1, Math.floor(options.offset ?? 1));
	const limit = Math.max(
		1,
		Math.min(MAX_SCOPED_DIFF_LINES, Math.floor(options.limit ?? DEFAULT_SCOPED_DIFF_LINES)),
	);
	const startIndex = offset - 1;
	const endIndex = startIndex + limit;

	const runScoped = async (
		args: string[],
		allowFailure: boolean,
	): Promise<{ code: number; result?: ScopedDiffResult }> => {
		const decoder = new StringDecoder("utf8");
		let sawAnyOutput = false;
		let lineIndex = 0;
		const collectedLines: string[] = [];
		let currentLine = "";
		let currentLineStarted = false;
		let outputChars = 0;
		let exceededCharBudget = false;
		let hasMoreLines = false;

		const processText = (text: string, stop?: () => void): void => {
			if (!text) return;
			sawAnyOutput = true;
			let pos = 0;
			while (pos < text.length) {
				const nl = text.indexOf("\n", pos);
				const segmentEnd = nl === -1 ? text.length : nl;
				const segment = text.slice(pos, segmentEnd);

				if (lineIndex >= startIndex && lineIndex < endIndex) {
					if (!currentLineStarted) {
						if (collectedLines.length > 0) {
							if (outputChars + 1 > MAX_SCOPED_DIFF_CHARS) {
								exceededCharBudget = true;
								stop?.();
								return;
							}
							outputChars += 1;
						}
						currentLineStarted = true;
					}
					const remaining = MAX_SCOPED_DIFF_CHARS - outputChars;
					if (segment.length > remaining) {
						currentLine += segment.slice(0, remaining);
						outputChars = MAX_SCOPED_DIFF_CHARS;
						collectedLines.push(currentLine);
						currentLine = "";
						currentLineStarted = false;
						exceededCharBudget = true;
						stop?.();
						return;
					}
					currentLine += segment;
					outputChars += segment.length;
				}

				if (nl === -1) {
					break;
				}

				if (lineIndex >= startIndex && lineIndex < endIndex) {
					collectedLines.push(currentLine);
					currentLine = "";
					currentLineStarted = false;
				}
				lineIndex += 1;
				pos = nl + 1;

				if (lineIndex >= endIndex) {
					hasMoreLines = true;
					stop?.();
					return;
				}
			}
		};

		const res = await streamGitStdout(args, {
			cwd: options.cwd,
			signal: options.signal,
			timeoutMs: options.timeoutMs,
			allowFailure,
			onStdoutChunk: (chunk, stop) => {
				processText(decoder.write(chunk), stop);
			},
		});

		if (res.code !== 0) {
			return { code: res.code };
		}

		if (!res.stoppedEarly) {
			const tail = decoder.end();
			if (tail) {
				processText(tail);
			}
		}

		if (!sawAnyOutput) {
			return {
				code: 0,
				result: { output: "", totalLines: 0, returnedLines: 0, truncated: false },
			};
		}

		let totalLines: number | undefined;
		if (!res.stoppedEarly) {
			if (!exceededCharBudget && !hasMoreLines && lineIndex >= startIndex && lineIndex < endIndex) {
				if (!currentLineStarted) {
					if (collectedLines.length > 0) {
						if (outputChars + 1 > MAX_SCOPED_DIFF_CHARS) {
							exceededCharBudget = true;
						} else {
							outputChars += 1;
							collectedLines.push("");
						}
					} else {
						collectedLines.push("");
					}
				} else {
					collectedLines.push(currentLine);
				}
			}
			totalLines = lineIndex + 1;
		}

		const truncated =
			exceededCharBudget ||
			hasMoreLines ||
			res.stoppedEarly ||
			(totalLines !== undefined && startIndex + collectedLines.length < totalLines);

		return {
			code: 0,
			result: {
				output: collectedLines.join("\n"),
				...(totalLines !== undefined ? { totalLines } : {}),
				returnedLines: collectedLines.length,
				truncated,
			},
		};
	};

	if (commit) {
		const args = [
			"show",
			"--no-color",
			"--no-ext-diff",
			"--format=medium",
			...(options.statOnly ? ["--stat"] : [`-U${contextLines}`, "--patch"]),
			commit,
			...(cleanedPath ? ["--", cleanedPath] : []),
		];
		const res = await runScoped(args, false);
		return res.result!;
	}

	const commonArgs = [
		"diff",
		"--no-color",
		"--no-ext-diff",
		...(options.statOnly ? ["--stat"] : [`-U${contextLines}`]),
	];
	const pathArgs = cleanedPath ? ["--", cleanedPath] : [];
	const threeDot = await runScoped(
		[...commonArgs, `${options.base}...${options.head}`, ...pathArgs],
		true,
	);
	if (threeDot.code === 0) {
		return threeDot.result!;
	}
	const twoDot = await runScoped([...commonArgs, options.base, options.head, ...pathArgs], false);
	return twoDot.result!;
}

export { branchSlug, sanitizeCommitMessage } from "./git-text.ts";
