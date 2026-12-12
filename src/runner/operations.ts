import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { isSafeRepositoryPath } from "../diff.ts";
import {
	commitAll,
	headCommit,
	listChangedPaths,
	prepareRepository,
	pushBranch,
	repositoryUrl,
	resetLocalGitConfig,
	resetSoftTo,
	revertWorkflowChanges,
	withGitAskpass,
} from "../git.ts";
import { buildShellEnvironment } from "../shell-env.ts";
import {
	findRepositoryFiles,
	grepRepository,
	type FindResult,
	type GrepResult,
} from "../search.ts";
import {
	buildBashSpawnSpec,
	buildScopedSpawnEnv,
	detectSystemdScopeSupport,
} from "../scopes.ts";
import { SecretMasker, collectSecretsFromEnv } from "../secrets.ts";

export interface RunnerConfig {
	workspaceRoot: string;
	remoteUrlForRepo?: (repo: string) => string;
	secrets?: SecretMasker;
}

const configMaskers = new WeakMap<RunnerConfig, SecretMasker>();

function maskerFor(config: RunnerConfig): SecretMasker {
	if (config.secrets) return config.secrets;
	let masker = configMaskers.get(config);
	if (!masker) {
		masker = new SecretMasker(collectSecretsFromEnv(process.env));
		configMaskers.set(config, masker);
	}
	return masker;
}

interface WorkspaceMarker {
	jobId: string;
	attempt: number;
	ref: string;
	localBranch: string | null;
	baseSha: string;
	remoteUrl: string;
}

export class RunnerError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function requireString(body: Record<string, unknown>, key: string): string {
	const value = body[key];
	if (typeof value !== "string" || value === "") {
		throw new RunnerError(400, `${key} must be a non-empty string`);
	}
	return value;
}

function optionalString(body: Record<string, unknown>, key: string): string | null {
	const value = body[key];
	if (value === undefined || value === null) return null;
	if (typeof value !== "string") {
		throw new RunnerError(400, `${key} must be a string`);
	}
	return value;
}

function requireNumber(body: Record<string, unknown>, key: string, fallback?: number): number {
	const value = body[key];
	if (value === undefined && fallback !== undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new RunnerError(400, `${key} must be a number`);
	}
	return value;
}

export function validateWorkspaceId(id: string): string {
	if (!/^[A-Za-z0-9._-]+$/.test(id)) {
		throw new RunnerError(400, "Invalid workspace id");
	}
	return id;
}

function resolveInside(root: string, path: string): string {
	if (!isSafeRepositoryPath(path)) {
		throw new RunnerError(400, `Unsafe workspace path: ${path}`);
	}
	const absolute = resolve(root, path);
	if (!absolute.startsWith(resolve(root) + sep)) {
		throw new RunnerError(400, `Workspace path escapes the checkout: ${path}`);
	}
	return absolute;
}

function readMarker(workspaceDir: string): WorkspaceMarker | null {
	try {
		const value = JSON.parse(
			readFileSync(join(workspaceDir, "checkout.json"), "utf8"),
		) as WorkspaceMarker;
		if (
			typeof value.attempt === "number" &&
			typeof value.ref === "string" &&
			typeof value.baseSha === "string" &&
			typeof value.remoteUrl === "string" &&
			(value.localBranch === null || typeof value.localBranch === "string")
		) {
			return value;
		}
	} catch {
		// Missing or invalid marker.
	}
	return null;
}

export function workspacePaths(config: RunnerConfig, id: string): { workspaceDir: string; repoDir: string } {
	validateWorkspaceId(id);
	const workspaceDir = join(config.workspaceRoot, id);
	return { workspaceDir, repoDir: join(workspaceDir, "repo") };
}

export async function createWorkspace(
	config: RunnerConfig,
	body: Record<string, unknown>,
): Promise<{ workspaceId: string; repoPath: string; baseSha: string }> {
	const jobId = validateWorkspaceId(requireString(body, "jobId"));
	const repo = requireString(body, "repo");
	const ref = requireString(body, "ref");
	const token = requireString(body, "token");
	maskerFor(config).add(token);
	const attempt = requireNumber(body, "attempt");
	const localBranch = optionalString(body, "localBranch");
	const detached = body.detached === true;
	const depth = requireNumber(body, "depth", 30);
	const remoteUrl =
		optionalString(body, "remoteUrl") ??
		config.remoteUrlForRepo?.(repo) ??
		repositoryUrl(repo);
	const { workspaceDir, repoDir } = workspacePaths(config, jobId);
	const marker = readMarker(workspaceDir);
	const reusable =
		marker !== null &&
		marker.attempt === attempt &&
		marker.ref === ref &&
		marker.localBranch === localBranch &&
		existsSync(join(repoDir, ".git"));
	if (reusable) {
		return { workspaceId: jobId, repoPath: repoDir, baseSha: marker.baseSha };
	}

	rmSync(repoDir, { recursive: true, force: true });
	mkdirSync(workspaceDir, { recursive: true });
	await withGitAskpass(async (askpassPath) => {
		await prepareRepository({
			dir: repoDir,
			fullName: repo,
			ref,
			...(localBranch !== null ? { localBranch } : {}),
			detached,
			depth,
			auth: { token, askpassPath },
			remoteUrl,
		});
	});
	const baseSha = await headCommit(repoDir);
	writeFileSync(
		join(workspaceDir, "checkout.json"),
		JSON.stringify(
			{ jobId, attempt, ref, localBranch, baseSha, remoteUrl } satisfies WorkspaceMarker,
			null,
			2,
		),
		"utf8",
	);
	return { workspaceId: jobId, repoPath: repoDir, baseSha };
}

function shellEnv(): NodeJS.ProcessEnv {
	return { ...buildShellEnvironment(), PAGER: "cat" };
}

export interface BashResult {
	output: string;
	exitCode: number;
	truncated: boolean;
}

async function runBash(
	config: RunnerConfig,
	repoDir: string,
	command: string,
	timeoutSeconds: number,
): Promise<BashResult> {
	const scope = await detectSystemdScopeSupport(config.workspaceRoot);
	const spec = buildBashSpawnSpec(command, scope);
	const spawnEnv = buildScopedSpawnEnv(shellEnv(), scope);
	const maskedStream = maskerFor(config).stream();
	return new Promise((resolvePromise) => {
		const limit = 200 * 1024;
		let output = "";
		let truncated = false;
		let killed = false;
		const child = spawn(spec.command, [...spec.args], {
			cwd: repoDir,
			env: spawnEnv,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});
		const append = (chunk: Buffer) => {
			if (truncated) return;
			output += maskedStream.write(chunk.toString("utf8"));
			if (Buffer.byteLength(output, "utf8") > limit) {
				output = output.slice(0, limit);
				truncated = true;
			}
		};
		child.stdout?.on("data", append);
		child.stderr?.on("data", append);
		const kill = () => {
			if (killed || !child.pid) return;
			killed = true;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		};
		const timer = setTimeout(kill, Math.max(1, timeoutSeconds) * 1000);
		child.on("close", (code) => {
			clearTimeout(timer);
			if (!truncated) {
				output += maskedStream.flush();
			}
			resolvePromise({
				output,
				exitCode: killed ? 124 : (code ?? 1),
				truncated,
			});
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			const tail = truncated ? "" : maskedStream.flush();
			resolvePromise({
				output: maskerFor(config).mask(`${output}${tail}\n${error.message}`),
				exitCode: 1,
				truncated,
			});
		});
	});
}


/**
 * One operation on an existing workspace. Both transports (the inbound HTTP
 * server and the outbound session) call this, so they cannot drift.
 */
export async function executeOperation(
	config: RunnerConfig,
	workspaceId: string,
	operation: string,
	body: Record<string, unknown>,
): Promise<unknown> {
	const { workspaceDir, repoDir } = workspacePaths(config, workspaceId);
	// Cleanup removes whatever exists, including nothing: a job may finish before
	// it ever checked anything out.
	if (operation === "cleanup") {
		rmSync(workspaceDir, { recursive: true, force: true });
		return { ok: true };
	}
	if (!existsSync(join(repoDir, ".git"))) {
		throw new RunnerError(404, "Workspace not found");
	}
	const marker = readMarker(workspaceDir);
	switch (operation) {
		case "read": {
			const path = requireString(body, "path");
			try {
				const raw = readFileSync(resolveInside(repoDir, path), "utf8");
				const bounded = raw.length > 512 * 1024 ? raw.slice(0, 512 * 1024) : raw;
				return { content: maskerFor(config).mask(bounded) };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					return { content: null };
				}
				throw error;
			}
		}
		case "write": {
			const path = requireString(body, "path");
			const content = body.content;
			if (typeof content !== "string") {
				throw new RunnerError(400, "content must be a string");
			}
			const absolute = resolveInside(repoDir, path);
			mkdirSync(dirname(absolute), { recursive: true });
			writeFileSync(absolute, content, "utf8");
			return { ok: true };
		}
		case "edit": {
			const path = requireString(body, "path");
			const edits = body.edits;
			if (!Array.isArray(edits)) throw new RunnerError(400, "edits must be an array");
			const absolute = resolveInside(repoDir, path);
			let content = readFileSync(absolute, "utf8");
			for (const raw of edits) {
				if (typeof raw !== "object" || raw === null) {
					throw new RunnerError(400, "Invalid edit");
				}
				const edit = raw as { oldText?: unknown; newText?: unknown };
				if (typeof edit.oldText !== "string" || typeof edit.newText !== "string") {
					throw new RunnerError(400, "Invalid edit");
				}
				const index = content.indexOf(edit.oldText);
				if (index === -1 || content.indexOf(edit.oldText, index + 1) !== -1) {
					throw new RunnerError(
						400,
						`Edit target must occur exactly once in ${path}`,
					);
				}
				content = content.slice(0, index) + edit.newText + content.slice(index + edit.oldText.length);
			}
			writeFileSync(absolute, content, "utf8");
			return { ok: true };
		}
		case "list": {
			const path = optionalString(body, "path") ?? ".";
			const directory = path === "." ? repoDir : resolveInside(repoDir, path);
			const entries = readdirSync(directory, { withFileTypes: true })
				.slice(0, 1000)
				.map((entry) => {
					const absolute = join(directory, entry.name);
					let kind: "file" | "directory" | "symlink" = "file";
					try {
						const stats = statSync(absolute);
						kind = stats.isDirectory() ? "directory" : stats.isSymbolicLink() ? "symlink" : "file";
					} catch {
						kind = "symlink";
					}
					return { name: entry.name, kind };
				})
				.sort((left, right) => left.name.localeCompare(right.name));
			return { entries };
		}
		case "grep": {
			const pattern = requireString(body, "pattern");
			const path = optionalString(body, "path") ?? undefined;
			const glob = optionalString(body, "glob") ?? undefined;
			const ignoreCase = body.ignoreCase === true;
			const literal = body.literal === true;
			const limit = body.limit === undefined ? undefined : requireNumber(body, "limit");
			try {
				const result: GrepResult = await grepRepository(repoDir, {
					pattern,
					...(path !== undefined ? { path } : {}),
					...(glob !== undefined ? { glob } : {}),
					...(ignoreCase ? { ignoreCase } : {}),
					...(literal ? { literal } : {}),
					...(limit !== undefined ? { limit } : {}),
				});
				return { ...result, output: maskerFor(config).mask(result.output) };
			} catch (error) {
				throw new RunnerError(400, error instanceof Error ? error.message : String(error));
			}
		}
		case "find": {
			const pattern = optionalString(body, "pattern") ?? undefined;
			const path = optionalString(body, "path") ?? undefined;
			const limit = body.limit === undefined ? undefined : requireNumber(body, "limit");
			try {
				const result: FindResult = await findRepositoryFiles(repoDir, {
					...(pattern !== undefined ? { pattern } : {}),
					...(path !== undefined ? { path } : {}),
					...(limit !== undefined ? { limit } : {}),
				});
				return result;
			} catch (error) {
				throw new RunnerError(400, error instanceof Error ? error.message : String(error));
			}
		}
		case "bash": {
			const command = requireString(body, "command");
			const timeout = requireNumber(body, "timeout", 120);
			return await runBash(config, repoDir, command, timeout);
		}
		case "head": {
			return { sha: await headCommit(repoDir) };
		}
		case "changed": {
			return { paths: await listChangedPaths(repoDir) };
		}
		case "revert-workflows": {
			const paths = body.paths;
			if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string")) {
				throw new RunnerError(400, "paths must be a string array");
			}
			return await revertWorkflowChanges(repoDir, paths as string[]);
		}
		case "commit": {
			const sha = await commitAll({
				cwd: repoDir,
				message: requireString(body, "message"),
				name: requireString(body, "name"),
				email: requireString(body, "email"),
			});
			return { sha };
		}
		case "push": {
			// A missing marker means the checkout is not the one we recorded, so
			// pushing would target an unknown remote. Fail here, not in git.
			if (marker === null) {
				throw new RunnerError(404, "Workspace marker is missing; re-create the workspace");
			}
			const remoteUrl = marker.remoteUrl;
			const token = requireString(body, "token");
			maskerFor(config).add(token);
			const branch = requireString(body, "branch");
			const force = body.force === true;
			await withGitAskpass(async (askpassPath) => {
				await pushBranch({
					cwd: repoDir,
					branch,
					force,
					remoteUrl,
					auth: { token, askpassPath },
				});
			});
			return { ok: true };
		}
		case "reset-config": {
			resetLocalGitConfig(repoDir, requireString(body, "repo"));
			return { ok: true };
		}
		case "reset-soft": {
			await resetSoftTo(repoDir, requireString(body, "sha"));
			return { ok: true };
		}
		case "remove": {
			rmSync(resolveInside(repoDir, requireString(body, "path")), {
				recursive: true,
				force: true,
			});
			return { ok: true };
		}
		case "cleanup": {
			rmSync(workspaceDir, { recursive: true, force: true });
			return { ok: true };
		}
		default:
			throw new RunnerError(404, "Unknown operation");
	}
}
