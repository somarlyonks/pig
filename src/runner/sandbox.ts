import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { Logger } from "../logger.ts";
import type { SecretMasker } from "../secrets.ts";

const execFileAsync = promisify(execFile);

export type SandboxMode = "readonly" | "readwrite";

export interface SandboxExecOptions {
	command: string;
	timeoutMs?: number | undefined;
	signal?: AbortSignal | undefined;
}

export interface SandboxExecResult {
	output: string;
	exitCode: number;
	truncated: boolean;
}

export interface BriefSandbox {
	readonly id: string;
	readonly mode: SandboxMode;
	exec(options: SandboxExecOptions): Promise<SandboxExecResult>;
	close(): Promise<void>;
}

export interface BriefSandboxStartOptions {
	briefId: string;
	repoDir: string;
	mode: SandboxMode;
	/** Non-secret public task metadata exposed inside the sandbox (e.g. PIG_BASE_SHA). */
	env?: Record<string, string> | undefined;
	signal?: AbortSignal | undefined;
}

export interface BriefSandboxProvider {
	readonly kind: string;
	start(options: BriefSandboxStartOptions): Promise<BriefSandbox>;
	/** Best-effort cleanup of orphaned sandboxes left by an earlier process crash. */
	reapOrphans?(): Promise<number>;
}

export interface AppleContainerSandboxConfig {
	image: string;
	containerBin?: string | undefined;
	reviewCpus?: number | undefined;
	reviewMemory?: string | undefined;
	workCpus?: number | undefined;
	workMemory?: string | undefined;
	logger: Logger;
	secrets?: SecretMasker | undefined;
	ownerPid?: number | undefined;
	isPidAlive?: ((pid: number) => boolean) | undefined;
}

const DEFAULT_IMAGE = "pig-runner:latest";
const DEFAULT_CONTAINER_BIN = "container";
const DEFAULT_REVIEW_CPUS = 2;
const DEFAULT_REVIEW_MEMORY = "2G";
const DEFAULT_WORK_CPUS = 3;
const DEFAULT_WORK_MEMORY = "4G";
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const MAX_EXEC_TIMEOUT_MS = 600_000;
const MAX_EXEC_OUTPUT_BYTES = 64 * 1024;
const SANDBOX_TTL_SECONDS = 86_400;
const REAP_ORPHANS_CONCURRENCY = 4;

/**
 * Generates a short, valid, unique container name per brief invocation,
 * embedding the owning runner PID so orphan cleanup never kills sandboxes
 * belonging to another live runner process on the same host.
 */
export function sandboxContainerName(
	briefId: string,
	nonce: string,
	ownerPid = process.pid,
): string {
	const hash = createHash("sha256").update(`${briefId}:${nonce}`).digest("hex").slice(0, 12);
	const clean = briefId
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 16);
	const pidPart = Number.isInteger(ownerPid) && ownerPid > 0 ? ownerPid : process.pid;
	return `pig-sbx-p${pidPart}-${clean || "brief"}-${hash}`;
}

export function extractSandboxOwnerPid(containerName: string): number | null {
	const match = /^pig-sbx-p(\d+)-/.exec(containerName);
	if (!match?.[1]) return null;
	const pid = Number.parseInt(match[1], 10);
	return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "ESRCH"
		) {
			return false;
		}
		// EPERM means the process exists under another user.
		return true;
	}
}

/**
 * Builds the `container run` arguments for an ephemeral per-brief microVM.
 *
 * - `readonly` (review): offline (`--network none`), immutable rootfs
 *   (`--read-only`, `--tmpfs /tmp`), read-only bind mount of `/work`,
 *   `--cap-drop ALL`, and zero credentials.
 * - `readwrite` (work): writable bind mount of only the brief's isolated
 *   checkout at `/work`, `--cap-drop ALL`, and zero credentials.
 */
export function buildAppleContainerStartArgs(
	config: Pick<
		AppleContainerSandboxConfig,
		"image" | "reviewCpus" | "reviewMemory" | "workCpus" | "workMemory"
	>,
	options: BriefSandboxStartOptions,
	containerName: string,
): string[] {
	const isReadonly = options.mode === "readonly";
	const cpus = isReadonly
		? (config.reviewCpus ?? DEFAULT_REVIEW_CPUS)
		: (config.workCpus ?? DEFAULT_WORK_CPUS);
	const memory = isReadonly
		? (config.reviewMemory ?? DEFAULT_REVIEW_MEMORY)
		: (config.workMemory ?? DEFAULT_WORK_MEMORY);
	const mountSpec = isReadonly
		? `type=bind,source=${options.repoDir},target=/work,readonly`
		: `type=bind,source=${options.repoDir},target=/work`;

	const args: string[] = [
		"run",
		"-d",
		"--rm",
		"--init",
		"--name",
		containerName,
		"--cpus",
		String(cpus),
		"--memory",
		memory,
		"--cap-drop",
		"ALL",
	];

	if (isReadonly) {
		args.push("--network", "none", "--read-only", "--tmpfs", "/tmp");
	}

	args.push(
		"--mount",
		mountSpec,
		"-w",
		"/work",
		"-e",
		"PAGER=cat",
		"-e",
		"GIT_PAGER=cat",
		"-e",
		"GIT_TERMINAL_PROMPT=0",
		"-e",
		"GIT_CONFIG_COUNT=1",
		"-e",
		"GIT_CONFIG_KEY_0=safe.directory",
		"-e",
		"GIT_CONFIG_VALUE_0=/work",
	);

	if (options.env) {
		for (const [key, value] of Object.entries(options.env)) {
			if (!/^[A-Z0-9_]+$/.test(key)) continue;
			args.push("-e", `${key}=${value}`);
		}
	}

	args.push(config.image, "sleep", String(SANDBOX_TTL_SECONDS));
	return args;
}

export class AppleContainerSandboxProvider implements BriefSandboxProvider {
	readonly kind = "apple-container";
	private readonly config: AppleContainerSandboxConfig;
	private readonly bin: string;

	constructor(config: AppleContainerSandboxConfig) {
		this.config = config;
		this.bin = config.containerBin ?? DEFAULT_CONTAINER_BIN;
	}

	async reapOrphans(): Promise<number> {
		let stdout = "";
		try {
			const listed = await execFileAsync(this.bin, ["list"], { timeout: 15_000 });
			stdout = listed.stdout;
		} catch {
			return 0;
		}
		const checkAlive = this.config.isPidAlive ?? isProcessAlive;
		const orphanIds: string[] = [];
		for (const line of stdout.split(/\r?\n/)) {
			const id = line.trim().split(/\s+/)[0] ?? "";
			const ownerPid = extractSandboxOwnerPid(id);
			if (ownerPid !== null && !checkAlive(ownerPid)) {
				orphanIds.push(id);
			}
		}
		if (orphanIds.length > 0) {
			let nextIndex = 0;
			const workerCount = Math.min(REAP_ORPHANS_CONCURRENCY, orphanIds.length);
			await Promise.all(
				Array.from({ length: workerCount }, async () => {
					for (;;) {
						const index = nextIndex;
						nextIndex += 1;
						const id = orphanIds[index];
						if (id === undefined) return;
						await execFileAsync(this.bin, ["stop", "--time", "5", id], {
							timeout: 15_000,
						}).catch(() => undefined);
						await execFileAsync(this.bin, ["delete", "--force", id], {
							timeout: 15_000,
						}).catch(() => undefined);
					}
				}),
			);
			this.config.logger.info("Reaped orphaned per-brief microVM sandboxes", {
				count: orphanIds.length,
				sandboxes: orphanIds,
			});
		}
		return orphanIds.length;
	}

	async start(options: BriefSandboxStartOptions): Promise<BriefSandbox> {
		const containerName = sandboxContainerName(
			options.briefId,
			`${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
			this.config.ownerPid,
		);
		const args = buildAppleContainerStartArgs(this.config, options, containerName);
		const startedAt = Date.now();
		try {
			await execFileAsync(this.bin, args, {
				timeout: 60_000,
				...(options.signal ? { signal: options.signal } : {}),
			});
		} catch (error) {
			// A cancelled or timed-out `container run -d` can leave a booted VM behind;
			// best-effort destroy it before rethrowing so it cannot leak until TTL.
			await execFileAsync(this.bin, ["stop", "--time", "5", containerName], {
				timeout: 15_000,
			}).catch(() => undefined);
			await execFileAsync(this.bin, ["delete", "--force", containerName], {
				timeout: 15_000,
			}).catch(() => undefined);
			const detail =
				error instanceof Error
					? `${error.message}${"stderr" in error && typeof error.stderr === "string" && error.stderr.trim() ? `: ${error.stderr.trim()}` : ""}`
					: String(error);
			throw new Error(`Could not start Apple Container sandbox ${containerName}: ${detail}`);
		}

		this.config.logger.info("Started per-brief microVM sandbox", {
			briefId: options.briefId,
			sandbox: containerName,
			mode: options.mode,
			bootMs: Date.now() - startedAt,
		});

		let closed = false;
		const bin = this.bin;
		const secrets = this.config.secrets;
		const logger = this.config.logger;

		const stopContainer = async (): Promise<void> => {
			if (closed) return;
			closed = true;
			await execFileAsync(bin, ["stop", "--time", "5", containerName], {
				timeout: 15_000,
			}).catch(() => undefined);
			await execFileAsync(bin, ["delete", "--force", containerName], {
				timeout: 15_000,
			}).catch(() => undefined);
			logger.debug("Destroyed per-brief microVM sandbox", {
				briefId: options.briefId,
				sandbox: containerName,
			});
		};

		return {
			id: containerName,
			mode: options.mode,
			exec: (execOptions) =>
				runInContainer({
					bin,
					containerName,
					command: execOptions.command,
					timeoutMs: execOptions.timeoutMs,
					signal: execOptions.signal,
					secrets,
				}),
			close: stopContainer,
		};
	}
}

function runInContainer(params: {
	bin: string;
	containerName: string;
	command: string;
	timeoutMs?: number | undefined;
	signal?: AbortSignal | undefined;
	secrets?: SecretMasker | undefined;
}): Promise<SandboxExecResult> {
	const rawTimeout =
		typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
			? params.timeoutMs
			: DEFAULT_EXEC_TIMEOUT_MS;
	const timeoutMs = Math.max(1_000, Math.min(MAX_EXEC_TIMEOUT_MS, rawTimeout));
	const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1_000));
	return new Promise((resolvePromise, rejectPromise) => {
		// Enforce the timeout inside the microVM so runaway processes are killed
		// inside the guest instead of outliving the host-side `container exec` client.
		const child = spawn(
			params.bin,
			[
				"exec",
				"-w",
				"/work",
				params.containerName,
				"timeout",
				"-k",
				"5",
				String(timeoutSec),
				"/bin/bash",
				"-lc",
				params.command,
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);

		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let truncated = false;
		let timedOut = false;
		let aborted = false;

		const append = (chunk: Buffer) => {
			if (totalBytes >= MAX_EXEC_OUTPUT_BYTES) {
				truncated = true;
				return;
			}
			const remaining = MAX_EXEC_OUTPUT_BYTES - totalBytes;
			if (chunk.length > remaining) {
				chunks.push(chunk.subarray(0, remaining));
				totalBytes += remaining;
				truncated = true;
			} else {
				chunks.push(chunk);
				totalBytes += chunk.length;
			}
		};

		child.stdout.on("data", append);
		child.stderr.on("data", append);

		const killChild = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// ignore
				}
			}, 2_000).unref();
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killChild();
		}, timeoutMs + 5_000);
		timer.unref();

		const onAbort = () => {
			aborted = true;
			killChild();
		};
		if (params.signal) {
			if (params.signal.aborted) {
				onAbort();
			} else {
				params.signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		const cleanup = () => {
			clearTimeout(timer);
			if (params.signal) {
				params.signal.removeEventListener("abort", onAbort);
			}
		};

		child.on("error", (error) => {
			cleanup();
			rejectPromise(error);
		});

		child.on("close", (code, signalName) => {
			cleanup();
			let output = Buffer.concat(chunks).toString("utf8");
			if (params.secrets) {
				output = params.secrets.mask(output);
			}
			if (timedOut) {
				output = `${output}${output ? "\n" : ""}[command timed out after ${Math.round(timeoutMs / 1000)}s]`;
			} else if (aborted) {
				output = `${output}${output ? "\n" : ""}[command cancelled]`;
			} else if (signalName && code === null) {
				output = `${output}${output ? "\n" : ""}[terminated by ${signalName}]`;
			}
			resolvePromise({
				output,
				exitCode: timedOut ? 124 : aborted ? 130 : (code ?? 1),
				truncated,
			});
		});
	});
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
	if (!raw?.trim()) return undefined;
	const parsed = Number(raw.trim());
	return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolveSandboxProviderFromEnv(
	logger: Logger,
	secrets?: SecretMasker,
	env: NodeJS.ProcessEnv = process.env,
): BriefSandboxProvider | null {
	const mode = (env.PIG_RUNNER_SANDBOX ?? "").trim().toLowerCase();
	if (!mode || mode === "none" || mode === "off") {
		return null;
	}
	if (mode === "apple-container") {
		return new AppleContainerSandboxProvider({
			image: env.PIG_RUNNER_SANDBOX_IMAGE?.trim() || DEFAULT_IMAGE,
			containerBin: env.PIG_RUNNER_CONTAINER_BIN?.trim() || DEFAULT_CONTAINER_BIN,
			reviewCpus: parseOptionalPositiveInt(env.PIG_RUNNER_SANDBOX_REVIEW_CPUS),
			reviewMemory: env.PIG_RUNNER_SANDBOX_REVIEW_MEMORY?.trim() || undefined,
			workCpus: parseOptionalPositiveInt(env.PIG_RUNNER_SANDBOX_WORK_CPUS),
			workMemory: env.PIG_RUNNER_SANDBOX_WORK_MEMORY?.trim() || undefined,
			logger,
			secrets,
		});
	}
	throw new Error(
		`Unsupported PIG_RUNNER_SANDBOX="${mode}". Use "apple-container" or "none".`,
	);
}
