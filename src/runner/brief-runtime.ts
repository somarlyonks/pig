import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createRegistry, Harness, type Conversation, type Extension, type Storage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { harnessSettings } from "../durable/harness-policy.ts";
import { wrapModelsWithCacheRetention } from "../durable/prompt-cache.ts";
import { cancelledBriefResult, type RunnerBriefRequest, type RunnerBriefResult } from "../durable/runner-brief.ts";
import { createWorkTools } from "../durable/tools.ts";
import { repositoryUrl, syncRepoMirror, withGitAskpass } from "../git.ts";
import type { Logger } from "../logger.ts";
import { repoDigest } from "../repositories.ts";
import { collectSecretsFromEnv, SecretMasker } from "../secrets.ts";
import { RunnerBriefStore } from "./brief-store.ts";
import { BriefSlotSemaphore, resolveMaxConcurrentBriefs } from "./concurrency.ts";
import {
	closeControlSandbox,
	ConversationExecutor,
	SandboxRegistry,
	type ActiveBriefControl,
	type PreparedBriefMirror,
} from "./conversation-executor.ts";
import { executeReviewBrief } from "./review-brief.ts";
import { resolveSandboxProviderFromEnv, type BriefSandbox, type BriefSandboxProvider } from "./sandbox.ts";
import { createRunnerReviewTools, createSandboxBashTool, createSubmitReviewTool } from "./tools.ts";
import { executeWorkBrief } from "./work-brief.ts";

export interface RunnerBriefRuntimeOptions {
	workspaceRoot: string;
	pigUrl?: string | undefined;
	token: string;
	logger: Logger;
	remoteUrlForRepo?: (repo: string) => string;
	/** Test seam: inject in-memory storage instead of opening SQLite on disk. */
	storage?: Storage;
	/** Test seam: inject a faux or custom model runtime instead of proxying to the Worker. */
	models?: Models;
	/** Optional per-brief microVM sandbox provider (defaults to PIG_RUNNER_SANDBOX env). */
	sandbox?: BriefSandboxProvider | null;
	secrets?: SecretMasker;
	/** Maximum concurrently executing briefs on this runner (defaults to PIG_RUNNER_MAX_BRIEFS or 5). */
	maxConcurrentBriefs?: number;
}

export interface RunnerBriefExecutorHandle {
	runBrief(brief: RunnerBriefRequest): Promise<RunnerBriefResult>;
	cancelBrief(briefId: string): Promise<{ cancelled: boolean }>;
	close(): Promise<void>;
}

function safeBriefDirName(briefId: string): string {
	const sanitized = briefId.replace(/[^A-Za-z0-9._-]/g, "_");
	if (!sanitized || sanitized === "." || sanitized === "..") {
		throw new Error(`Invalid briefId: ${briefId}`);
	}
	return sanitized;
}

async function teardownControlHandles(conversation: Conversation | null, sandbox: BriefSandbox | null): Promise<void> {
	if (conversation) await conversation.abort(BACKGROUND_CONTEXT).catch(() => undefined);
	if (sandbox) await sandbox.close().catch(() => undefined);
}

interface RunnerBriefRuntimeDeps {
	workspaceRoot: string;
	logger: Logger;
	remoteUrlForRepo: ((repo: string) => string) | undefined;
	secrets: SecretMasker;
	harness: Harness;
	store: RunnerBriefStore;
	sandboxes: SandboxRegistry;
	conversationExecutor: ConversationExecutor;
	sandboxProvider: BriefSandboxProvider | null;
	workTools: Extension;
	reviewTools: Extension;
	briefSlots: BriefSlotSemaphore;
}

export class RunnerBriefRuntime implements RunnerBriefExecutorHandle {
	private readonly deps: RunnerBriefRuntimeDeps;
	private readonly inFlight = new Map<string, Promise<RunnerBriefResult>>();
	private readonly controls = new Map<string, ActiveBriefControl>();

	private constructor(deps: RunnerBriefRuntimeDeps) {
		this.deps = deps;
	}

	static async open(options: RunnerBriefRuntimeOptions): Promise<RunnerBriefRuntime> {
		mkdirSync(options.workspaceRoot, { recursive: true });
		const secrets = options.secrets ?? new SecretMasker(collectSecretsFromEnv(process.env));
		secrets.add(options.token);

		const sandboxProvider =
			options.sandbox !== undefined ? options.sandbox : resolveSandboxProviderFromEnv(options.logger, secrets);
		const storage =
			options.storage ??
			(await openNodeSqliteStorage(join(options.workspaceRoot, "runner-state.sqlite"), { prefix: "runner_" }));

		const mutableModels = options.models ? null : builtinModels();
		const models = options.models ?? wrapModelsWithCacheRetention(mutableModels!, "short");
		const sandboxes = new SandboxRegistry();
		const sandboxBash = createSandboxBashTool(sandboxes.lookup);

		const registry = createRegistry();
		const workTools = sandboxProvider
			? createWorkTools({ secrets, bash: sandboxBash, name: "pig.runner-sandbox-work-tools" })
			: createWorkTools({ secrets });
		const reviewTools = createRunnerReviewTools(
			secrets,
			createSubmitReviewTool(),
			sandboxProvider ? sandboxBash : undefined,
		);
		registry.install(workTools);
		registry.install(reviewTools);

		const harness = await Harness.open(
			storage,
			{
				models,
				registry,
				// Local tools run in parallel with zero network hops.
				settings: harnessSettings({ toolExecution: "parallel", streamTimeoutMs: 15 * 60_000 }),
				env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? options.workspaceRoot }),
				now: () => Date.now(),
				onReport: (report) => {
					options.logger.error("Runner pi-durable report", { kind: report.kind, error: report.error });
				},
			},
			BACKGROUND_CONTEXT,
		);
		harness.resume();

		const maxConcurrentBriefs = resolveMaxConcurrentBriefs(options.maxConcurrentBriefs);
		if (sandboxProvider) {
			options.logger.info("Runner brief runtime enabled per-brief microVM sandbox", {
				sandbox: sandboxProvider.kind,
				maxConcurrentBriefs,
			});
			await sandboxProvider.reapOrphans?.().catch(() => undefined);
		}

		const store = new RunnerBriefStore(harness);
		const conversationExecutor = new ConversationExecutor({
			harness, store, sandboxes, mutableModels, pigUrl: options.pigUrl, token: options.token,
		});
		const instance = new RunnerBriefRuntime({
			workspaceRoot: options.workspaceRoot, logger: options.logger, remoteUrlForRepo: options.remoteUrlForRepo,
			secrets, harness, store, sandboxes, conversationExecutor, sandboxProvider, workTools, reviewTools,
			briefSlots: new BriefSlotSemaphore(maxConcurrentBriefs),
		});
		await store.pruneExpiredBriefs().catch(() => undefined);
		return instance;
	}

	runBrief(brief: RunnerBriefRequest): Promise<RunnerBriefResult> {
		const existing = this.inFlight.get(brief.briefId);
		if (existing) return existing;

		const control: ActiveBriefControl = { controller: new AbortController(), conversation: null, sandbox: null };
		this.controls.set(brief.briefId, control);

		const promise = (async (): Promise<RunnerBriefResult> => {
			const persisted = await this.deps.store.getCompletedResult(brief.briefId);
			if (persisted) return persisted;
			if (control.controller.signal.aborted) return cancelledBriefResult(brief);
			return this.executeBrief(brief, control);
		})().finally(() => {
			this.inFlight.delete(brief.briefId);
			this.controls.delete(brief.briefId);
		});
		this.inFlight.set(brief.briefId, promise);
		return promise;
	}

	async cancelBrief(briefId: string): Promise<{ cancelled: boolean }> {
		const control = this.controls.get(briefId);
		if (!control) return { cancelled: false };
		control.controller.abort(new Error("Brief cancelled by PiG."));
		await teardownControlHandles(control.conversation, control.sandbox);
		return { cancelled: true };
	}

	async close(): Promise<void> {
		const activeControls = [...this.controls.values()].map((c) => ({ ...c }));
		for (const { controller } of activeControls) controller.abort(new Error("Runner shutting down."));
		await Promise.allSettled(
			activeControls.map(({ conversation, sandbox }) => teardownControlHandles(conversation, sandbox)),
		);
		if (this.inFlight.size > 0) {
			let graceTimer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.allSettled([...this.inFlight.values()]),
					new Promise<void>((resolve) => {
						graceTimer = setTimeout(resolve, 15_000);
						graceTimer.unref?.();
					}),
				]);
			} finally {
				if (graceTimer) clearTimeout(graceTimer);
			}
		}
		this.controls.clear();
		this.deps.sandboxes.clear();
		await this.deps.harness.close(BACKGROUND_CONTEXT);
	}

	private readonly withPreparedBriefMirror = async <T>(
		brief: RunnerBriefRequest,
		refs: string[],
		control: ActiveBriefControl,
		run: (paths: PreparedBriefMirror) => Promise<T>,
		expectedCommits?: Readonly<Record<string, string>>,
	): Promise<T> => {
		const briefDir = join(this.deps.workspaceRoot, "briefs", safeBriefDirName(brief.briefId));
		const repoDir = join(briefDir, "repo");
		const mirrorDir = join(this.deps.workspaceRoot, "_mirrors", `${repoDigest(brief.repo)}.git`);
		const remoteUrl = this.deps.remoteUrlForRepo?.(brief.repo) ?? brief.remoteUrl ?? repositoryUrl(brief.repo);
		try {
			await rm(repoDir, { recursive: true, force: true });
			mkdirSync(briefDir, { recursive: true });
			await withGitAskpass((askpassPath) =>
				syncRepoMirror({
					mirrorDir,
					remoteUrl,
					refs,
					auth: { token: brief.gitToken, askpassPath },
					expectedCommits,
					signal: control.controller.signal,
				}),
			);
			return await run({ repoDir, mirrorDir, remoteUrl });
		} finally {
			await closeControlSandbox(control);
			try {
				await rm(briefDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup: never discard a finished brief result on EBUSY/EPERM.
			}
		}
	};

	private async executeBrief(brief: RunnerBriefRequest, control: ActiveBriefControl): Promise<RunnerBriefResult> {
		const releaseSlot = await this.deps.briefSlots.acquire(control.controller.signal);
		if (!releaseSlot) return cancelledBriefResult(brief);

		const releaseToken = this.deps.secrets.addTemporary(brief.gitToken);
		const startedAt = Date.now();
		this.deps.logger.info("Runner brief started", {
			briefId: brief.briefId,
			kind: brief.kind,
			repo: brief.repo,
			maxTurns: brief.maxTurns,
		});
		try {
			const execDeps = { ...this.deps, withPreparedBriefMirror: this.withPreparedBriefMirror };
			const result =
				brief.kind === "review"
					? await executeReviewBrief(brief, control, execDeps)
					: await executeWorkBrief(brief, control, execDeps);
			const durationMs = Date.now() - startedAt;
			const baseLog = { briefId: brief.briefId, kind: brief.kind, repo: brief.repo, durationMs };
			if (result.status === "done") {
				await this.deps.store.persistCompletedResult(brief, result);
				this.deps.logger.info("Runner brief completed", {
					...baseLog,
					requests: result.cacheMetrics?.requests ?? 0,
					...(result.kind === "review"
						? { findings: result.review?.findings.length ?? 0, verdict: result.review?.verdict ?? null, diffTooLarge: result.diffTooLarge ?? false }
						: { pushed: result.pushed, commitSha: result.commitSha?.slice(0, 10) ?? null }),
				});
			} else {
				this.deps.logger.warn("Runner brief did not complete", {
					...baseLog,
					status: result.status,
					reason: result.reason ?? null,
					error: result.error,
				});
			}
			return result;
		} finally {
			releaseToken();
			releaseSlot();
		}
	}
}
