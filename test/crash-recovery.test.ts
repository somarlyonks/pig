import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubClient as Octokit } from "../src/github/app.ts";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, type TaskId } from "@earendil-works/pi-durable";
import type { AppConfig } from "../src/config.ts";
import { runGit } from "../src/git.ts";
import { createLocalBriefRunner } from "../src/durable/local-brief.ts";
import { createLocalWorkspace } from "../src/durable/local-workspace.ts";
import type { BriefRunnerOptions } from "../src/jobs/brief.ts";
import type { JobWorkspace } from "../src/durable/workspace.ts";
import {
	RunnerBridge,
	staleQueuedCalls,
	takeNextCallForDispatch,
	type RunnerCall,
	type RunnerCallRecord,
} from "../src/durable/outbound-runner.ts";
import { createIlinkRuntime } from "../src/ilink/runtime.ts";
import type { IlinkSender, IlinkTextDelivery } from "../src/ilink/sender.ts";
import { defaultRepoConfig } from "../src/repo-config.ts";
import { runReviewJob } from "../src/jobs/handlers/review.ts";
import { runWorkJob } from "../src/jobs/handlers/work.ts";
import type { CodingJobContext, JobInfo } from "../src/jobs/context.ts";
import type { ReviewJobRequest, WorkJobRequest } from "../src/jobs/types.ts";
import { TransientJobError } from "../src/jobs/errors.ts";
import type { Logger } from "../src/logger.ts";

function silentLogger(): Logger {
	const logger: Logger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => logger,
	};
	return logger;
}

/** Only the fields a `LocalBriefRunner` reads; the agent loop is substituted. */
function localBriefOptions(options: {
	workspace: JobWorkspace;
	remoteUrl: string;
	jobId: string;
	taskId: TaskId;
	attempt: number;
	octokit?: Octokit;
	repoInfo?: BriefRunnerOptions["repoInfo"];
}): BriefRunnerOptions {
	return {
		logger: silentLogger(),
		harness: {} as never,
		octokit: options.octokit ?? ({} as Octokit),
		repoInfo: options.repoInfo ?? {
			owner: "acme",
			name: "app",
			fullName: "acme/app",
			defaultBranch: "main",
			archived: false,
		},
		jobId: options.jobId,
		taskId: options.taskId,
		attempt: options.attempt,
		model: {
			provider: "faux",
			id: "faux-1",
			name: "Faux",
			api: "openai-completions",
			baseUrl: "https://faux.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		},
		thinking: null,
		instructions: { work: "Work", review: "Review" },
		toolExtensions: { work: {} as never, review: {} as never },
		workspace: options.workspace,
		context: {} as never,
		remoteUrl: options.remoteUrl,
		getGitToken: async () => "fake-token",
		addEvent: async () => {},
		recordCacheMetrics: async () => {},
	};
}

async function createLocalBareRepo(): Promise<{
	dir: string;
	bare: string;
	headSha: string;
}> {
	const dir = mkdtempSync(join(tmpdir(), "pig-crash-git-"));
	const work = join(dir, "work");
	const bare = join(dir, "remote.git");
	mkdirSync(work, { recursive: true });
	await runGit(["init", "-b", "main"], { cwd: work });
	await runGit(["config", "user.name", "Test"], { cwd: work });
	await runGit(["config", "user.email", "test@example.com"], { cwd: work });
	writeFileSync(join(work, "hello.txt"), "hello\n", "utf8");
	await runGit(["add", "hello.txt"], { cwd: work });
	await runGit(["commit", "-m", "initial"], { cwd: work });
	const headSha = (await runGit(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();
	await runGit(["clone", "--bare", work, bare], { cwd: dir });
	return { dir, bare, headSha };
}

test("work job recovers cleanly from a crash between pushBranch and checkpoint commit", async () => {
	const repo = await createLocalBareRepo();
	const wsRoot = mkdtempSync(join(tmpdir(), "pig-crash-ws-"));
	try {
		let checkpoint: unknown = null;
		let pushCrashed = false;
		const createdPrs: Array<{ head: string; base: string; title: string }> = [];
		const octokit = {
			issues: {
				get: async () => ({
					data: { number: 7, state: "open", title: "Fix greeting", body: "Change hello" },
				}),
				listComments: async () => ({ data: [] }),
			},
			pulls: {
				list: async () => ({
					data: createdPrs.map((pr, i) => ({
						number: i + 10,
						head: { ref: pr.head },
						html_url: `https://github.com/acme/app/pull/${i + 10}`,
					})),
				}),
				create: async (params: { head: string; base: string; title: string }) => {
					createdPrs.push({ head: params.head, base: params.base, title: params.title });
					return {
						data: {
							number: 10,
							html_url: "https://github.com/acme/app/pull/10",
						},
					};
				},
				update: async () => ({
					data: { number: 10, html_url: "https://github.com/acme/app/pull/10" },
				}),
			},
			users: {
				getByUsername: async () => ({ data: { id: 42 } }),
			},
		} as unknown as Octokit;

		const request: WorkJobRequest = {
			kind: "work",
			origin: "github",
			actor: "alice",
			instructions: "Update hello.txt",
			target: "new",
			receivedAt: Date.now(),
			source: {
				type: "issue",
				number: 7,
				title: "Fix greeting",
			},
			trigger: {
				commentId: 101,
				commentBody: "@pig fix update hello",
				commentAuthor: "alice",
				reviewComment: null,
			},
		};

		const makeContext = (attempt: number): CodingJobContext => {
			const signal = new AbortController().signal;
			const job: JobInfo = {
				id: "55",
				installationId: 1,
				repo: "acme/app",
				kind: "work",
				attempts: attempt,
				maxAttempts: 3,
				createdAt: Date.now(),
			};
			const workspace = createLocalWorkspace({
				config: { workspaceRoot: wsRoot } as AppConfig,
				taskId: 55 as TaskId,
				attempt,
				input: {
					installationId: 1,
					repo: "acme/app",
					idempotencyKey: "work-55",
					request,
					previousTaskId: null,
					maxAttempts: 3,
					createdAt: job.createdAt,
				},
				signal,
				getGitToken: async () => "fake-token",
				remoteUrlForRepo: () => repo.bare,
			});
			return {
				job,
				request,
				repoInfo: {
					owner: "acme",
					name: "app",
					fullName: "acme/app",
					defaultBranch: "main",
					archived: false,
				},
				config: defaultRepoConfig(),
				octokit,
				appSlug: "pig",
				appId: 99,
				logger: silentLogger(),
				signal,
				checkpoint,
				setCheckpoint: async (value) => {
					checkpoint = value;
				},
				updateProgress: async () => {},
				setProgressAnchor: () => {},
				cancelRepositoryJobs: async () => ({ cancelled: 0, running: 0 }),
				listJobs: async () => [],
				addEvent: async () => {},
				now: () => Date.now(),
				settings: { model: null, thinking: null, timeoutMs: 30_000 },
				brief: createLocalBriefRunner({
					...localBriefOptions({
						workspace,
						remoteUrl: repo.bare,
						jobId: job.id,
						taskId: 55 as TaskId,
						attempt,
					}),
					runAgent: async (agentOptions) => {
						writeFileSync(join(agentOptions.cwd, "hello.txt"), `hello attempt ${attempt}\n`, "utf8");
						return {
							status: "done",
							finalText: JSON.stringify({
								title: "Update hello.txt",
								body: "Updated greeting",
								summary: "Updated hello.txt",
								commit_message: "Update hello.txt",
							}),
							error: null,
							retryable: false,
						};
					},
				}),
				crashHooks: {
					afterPushBeforeCheckpoint: () => {
						if (!pushCrashed) {
							pushCrashed = true;
							throw new TransientJobError("simulated crash after push before checkpoint");
						}
					},
				},
			};
		};

		// Attempt 1 pushes the deterministic branch then crashes before writing the pushed checkpoint.
		await assert.rejects(() => runWorkJob(makeContext(1)), /simulated crash after push/);
		assert.equal(pushCrashed, true);
		assert.equal(createdPrs.length, 0);

		// Attempt 2 retries cleanly, force-pushes the deterministic `new` branch, and opens one PR.
		const outcome = await runWorkJob(makeContext(2));
		assert.equal(createdPrs.length, 1);
		assert.match(outcome.comment ?? "", /pull\/10/);
	} finally {
		rmSync(repo.dir, { recursive: true, force: true });
		rmSync(wsRoot, { recursive: true, force: true });
	}
});

test("review job recovers from crash between createReview and checkpoint without posting a duplicate review", async () => {
	const repo = await createLocalBareRepo();
	const wsRoot = mkdtempSync(join(tmpdir(), "pig-crash-review-ws-"));
	try {
		await runGit(["update-ref", "refs/pull/12/head", repo.headSha], { cwd: repo.bare });
		let checkpoint: unknown = null;
		let reviewCrashed = false;
		const postedReviews: Array<{
			html_url: string;
			commit_id: string;
			state: string;
			user: { login: string };
		}> = [];

		const diff = [
			"diff --git a/hello.txt b/hello.txt",
			"index e69de29..ce01362 100644",
			"--- a/hello.txt",
			"+++ b/hello.txt",
			"@@ -1 +1 @@",
			"-old",
			"+hello",
		].join("\n");

		const octokit = {
			request: async () => ({ data: diff }),
			pulls: {
				get: async () => ({
					data: {
						number: 12,
						title: "Test PR",
						body: "Body",
						state: "open",
						merged: false,
						draft: false,
						user: { login: "alice" },
						head: { sha: repo.headSha, ref: "feat" },
						base: { ref: "main", sha: repo.headSha },
					},
				}),
				listFiles: async () => ({
					data: [{ filename: "hello.txt", status: "modified", additions: 1, deletions: 1 }],
				}),
				listCommits: async () => ({ data: [] }),
				listReviews: async () => ({ data: postedReviews }),
				createReview: async (params: { commit_id: string; event: string }) => {
					const created = {
						html_url: `https://github.com/acme/app/pull/12#pullrequestreview-${postedReviews.length + 1}`,
						commit_id: params.commit_id,
						state: params.event,
						user: { login: "pig[bot]" },
					};
					postedReviews.push(created);
					return { data: created };
				},
			},
		} as unknown as Octokit;

		const request: ReviewJobRequest = {
			kind: "review",
			origin: "github",
			actor: "alice",
			receivedAt: Date.now(),
			source: { type: "pull_request", number: 12, title: "Test PR" },
			headSha: repo.headSha,
			auto: true,
			focus: null,
			trigger: {
				commentId: null,
				commentBody: null,
				commentAuthor: null,
				reviewComment: null,
			},
		};

		const makeContext = (attempt: number): CodingJobContext => {
			const signal = new AbortController().signal;
			const createdAt = Date.now();
			return {
				job: {
					id: "88",
					installationId: 1,
					repo: "acme/app",
					kind: "review",
					attempts: attempt,
					maxAttempts: 3,
					createdAt,
				},
				request,
				repoInfo: {
					owner: "acme",
					name: "app",
					fullName: "acme/app",
					defaultBranch: "main",
					archived: false,
				},
				config: defaultRepoConfig(),
				octokit,
				appSlug: "pig",
				appId: 99,
				logger: silentLogger(),
				signal,
				checkpoint,
				setCheckpoint: async (value) => {
					checkpoint = value;
				},
				updateProgress: async () => {},
				setProgressAnchor: () => {},
				cancelRepositoryJobs: async () => ({ cancelled: 0, running: 0 }),
				listJobs: async () => [],
				addEvent: async () => {},
				now: () => Date.now(),
				settings: { model: null, thinking: null, timeoutMs: 30_000 },
				brief: createLocalBriefRunner({
					...localBriefOptions({
						workspace: createLocalWorkspace({
							config: { workspaceRoot: wsRoot } as AppConfig,
							taskId: 88 as TaskId,
							attempt,
							input: {
								installationId: 1,
								repo: "acme/app",
								idempotencyKey: "review-88",
								request,
								previousTaskId: null,
								maxAttempts: 3,
								createdAt,
							},
							signal,
							getGitToken: async () => "fake-token",
							remoteUrlForRepo: () => repo.bare,
						}),
						remoteUrl: repo.bare,
						jobId: "88",
						taskId: 88 as TaskId,
						attempt,
						octokit,
						repoInfo: {
							owner: "acme",
							name: "app",
							fullName: "acme/app",
							defaultBranch: "main",
							archived: false,
						},
					}),
					runAgent: async () => ({
						status: "done",
						finalText: JSON.stringify({ summary: "Looks good", verdict: "comment", findings: [] }),
						error: null,
						retryable: false,
					}),
				}),
				crashHooks: {
					afterReviewBeforeCheckpoint: () => {
						if (!reviewCrashed) {
							reviewCrashed = true;
							throw new TransientJobError("simulated crash after createReview before checkpoint");
						}
					},
				},
			};
		};

		await assert.rejects(() => runReviewJob(makeContext(1)), /simulated crash after createReview/);
		assert.equal(postedReviews.length, 1);

		// Retry sees the already-posted review for the same head commit and never posts a second one.
		const outcome = await runReviewJob(makeContext(2));
		assert.equal(postedReviews.length, 1);
		assert.match(outcome.summary, /already reviewed/i);
	} finally {
		rmSync(repo.dir, { recursive: true, force: true });
		rmSync(wsRoot, { recursive: true, force: true });
	}
});

test("iLink turn recovers from crash after chunk send before commit without resending committed chunks", async () => {
	const sent: IlinkTextDelivery[] = [];
	const sender: IlinkSender = {
		sendText: async (delivery) => {
			sent.push(delivery);
		},
		setTyping: async () => {},
	};

	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	// Two paragraphs > 1800 chars total so splitForWechat produces 2 chunks.
	const twoChunkReply = `${"第一段。".repeat(400)}\n\n${"第二段。".repeat(400)}`;
	faux.setResponses([fauxAssistantMessage(twoChunkReply)]);
	const models = createModels();
	models.setProvider(faux.provider);

	let crashedChunk1 = false;
	const runtime = await createIlinkRuntime({
		storage: new MemoryStorage(),
		models,
		sender,
		config: {
			modelSpec: null,
			thinking: null,
			instructions: "Be helpful",
			allowedUsers: null,
			maxTurns: 4,
			turnTimeoutMs: 10_000,
			maxDeliveryAttempts: 4,
		},
		logger: silentLogger(),
		retryDelayMs: () => 20,
		crashHooks: {
			afterChunkSentBeforeCommit: ({ chunkIndex }) => {
				// Let chunk 0 commit, then crash right after chunk 1 is sent before committing chunk 1.
				if (chunkIndex === 1 && !crashedChunk1) {
					crashedChunk1 = true;
					throw new Error("simulated crash after chunk 1 before commit");
				}
			},
		},
	});
	try {
		await runtime.setCredentials({
			botToken: "tok",
			baseUrl: "https://ilinkai.weixin.qq.com",
			botId: "bot@im.bot",
			ownerUserId: "alice@im.wechat",
		});
		await runtime.admitUpdates({
			cursor: "",
			nextCursor: "c1",
			messages: [
				{
					messageId: "m-crash-1",
					fromUserId: "alice@im.wechat",
					contextToken: "ctx-1",
					createdAt: Date.now(),
					text: "给我一段很长的回答",
					kinds: ["text"],
				},
			],
		});

		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			const turns = await runtime.listTurns(5);
			if (turns[0]?.status === "delivered") break;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}

		const turns = await runtime.listTurns(5);
		assert.equal(turns[0]?.status, "delivered");
		assert.equal(crashedChunk1, true);
		// Chunk 0 was committed before the crash so it was sent ONCE; chunk 1 was retried with the same clientId.
		const chunk0Sends = sent.filter((item) => item.clientId.endsWith("-0"));
		const chunk1Sends = sent.filter((item) => item.clientId.endsWith("-1"));
		assert.equal(chunk0Sends.length, 1);
		assert.equal(chunk1Sends.length, 2);
		assert.equal(chunk1Sends[0]?.clientId, chunk1Sends[1]?.clientId);
	} finally {
		await runtime.shutdown();
	}
});

test("outbound runner crash after claim never dispatches the delivered call again", async () => {
	const stored: Record<string, RunnerCallRecord> = {};
	const bridge = new RunnerBridge({
		now: () => 1_700_000_000_000,
		timeoutMs: 200,
		persist: async (call: RunnerCall) => {
			stored[call.id] = {
				callId: call.id,
				operation: call.operation,
				args: call.args as never,
				createdAt: 1_700_000_000_000,
				deliveredAt: null,
			};
		},
		clear: async (callId: string) => {
			delete stored[callId];
		},
		claim: async () => {
			const next = takeNextCallForDispatch({ calls: stored });
			const entry = next ? stored[next.id] : null;
			if (!next || !entry) return null;
			stored[next.id] = { ...entry, deliveredAt: 1_700_000_000_010 };
			return next;
		},
		crashHooks: {
			afterClaimBeforeReturn: () => {
				throw new Error("simulated DO crash right after handing off call");
			},
		},
	});

	const pending = bridge.call("run-brief", { briefId: "job-1:a1" });
	// Prevent unhandled rejection when the simulated DO drops the waiter.
	pending.catch(() => {});

	await assert.rejects(() => bridge.claimNextCall(), /simulated DO crash/);

	// The durable slot recorded deliveredAt before the crash:
	assert.deepEqual(staleQueuedCalls({ calls: stored }), [
		{ callId: Object.keys(stored)[0], operation: "run-brief", delivered: true },
	]);
	// A second poll MUST NOT re-dispatch the already-delivered call.
	assert.equal(takeNextCallForDispatch({ calls: stored }), null);
});

test("TLA+ specifications in spec/ have matching module headers and configurations", () => {
	for (const name of ["OutboundRunner", "IlinkOutbox", "JobChain"]) {
		const tlaPath = join(process.cwd(), "spec", `${name}.tla`);
		const cfgPath = join(process.cwd(), "spec", `${name}.cfg`);
		assert.equal(existsSync(tlaPath), true, `missing ${tlaPath}`);
		assert.equal(existsSync(cfgPath), true, `missing ${cfgPath}`);
		const tla = readFileSync(tlaPath, "utf8");
		const cfg = readFileSync(cfgPath, "utf8");
		assert.match(tla, new RegExp(`MODULE ${name}`));
		assert.match(cfg, /SPECIFICATION\s+Spec/);
		assert.match(cfg, /INVARIANTS/);
	}
});
