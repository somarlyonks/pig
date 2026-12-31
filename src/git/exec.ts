import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { abortError } from "../abort-error.ts";
import { runSpawnStream } from "../spawn-stream.ts";

const execFileAsync = promisify(execFile);

export class GitError extends Error {
	readonly stderr: string;

	constructor(message: string, stderr = "") {
		super(message);
		this.name = "GitError";
		this.stderr = stderr;
	}
}

export interface GitAuth {
	token: string;
	askpassPath: string;
}

export interface GitRunOptions {
	cwd: string;
	auth?: GitAuth | undefined;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
	allowFailure?: boolean | undefined;
	maxBuffer?: number | undefined;
	gitPath?: string | undefined;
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

export function gitEnvironment(auth: GitAuth | undefined): NodeJS.ProcessEnv {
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

export const GIT_READONLY_FLAGS: readonly string[] = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"credential.helper=",
];

const DEFAULT_GIT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_GIT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_STREAM_STDERR_BYTES = 64 * 1024;
const SIGKILL_FALLBACK_MS = 1_000;

export async function runGit(args: string[], options: GitRunOptions): Promise<GitResult> {
	try {
		const result = await execFileAsync(
			options.gitPath ?? "git",
			[...GIT_READONLY_FLAGS, ...args],
			{
				cwd: options.cwd,
				env: gitEnvironment(options.auth),
				timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
				maxBuffer: options.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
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

export interface StreamGitOptions {
	cwd: string;
	auth?: GitAuth | undefined;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
	allowFailure?: boolean | undefined;
	onStdoutChunk: (chunk: Buffer, stop: () => void) => void;
}

export interface StreamGitResult {
	code: number;
	stderr: string;
	stoppedEarly: boolean;
}

export async function streamGitStdout(
	args: string[],
	options: StreamGitOptions,
): Promise<StreamGitResult> {
	if (options.signal?.aborted) {
		throw abortError(options.signal);
	}

	const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
	const res = await runSpawnStream({
		command: "git",
		args: [...GIT_READONLY_FLAGS, ...args],
		cwd: options.cwd,
		env: gitEnvironment(options.auth),
		signal: options.signal,
		timeoutMs,
		maxStderrBytes: MAX_STREAM_STDERR_BYTES,
		sigkillGraceMs: SIGKILL_FALLBACK_MS,
		onStdoutChunk: options.onStdoutChunk,
	});

	if (res.aborted) {
		throw abortError(options.signal!);
	}
	if (res.hasCallbackError) {
		throw res.callbackError;
	}
	if (res.timedOut) {
		throw new GitError(`git ${args[0] ?? "command"} timed out after ${timeoutMs}ms`, res.stderr);
	}
	if (res.stoppedEarly) {
		return { code: 0, stderr: res.stderr, stoppedEarly: true };
	}
	if (res.code === 0) {
		return { code: 0, stderr: res.stderr, stoppedEarly: false };
	}
	if (options.allowFailure) {
		return { code: res.code ?? 1, stderr: res.stderr, stoppedEarly: false };
	}
	const fallbackDetail = res.spawnError
		? res.spawnError.message || "unknown git failure"
		: res.signal
			? `terminated by signal ${res.signal}`
			: `exited with code ${res.code ?? 1}`;
	const detail = res.stderr.trim() || fallbackDetail;
	throw new GitError(`git ${args[0] ?? "command"} failed: ${detail.slice(0, 5000)}`, res.stderr);
}
