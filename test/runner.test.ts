import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../src/git.ts";
import { RemoteRunnerClient } from "../src/durable/remote-runner.ts";
import { startRunnerServer, type RunningRunner } from "../src/runner/server.ts";

async function setup(): Promise<{
	runner: RunningRunner;
	client: RemoteRunnerClient;
	root: string;
	bare: string;
}> {
	const root = mkdtempSync(join(tmpdir(), "pig-runner-"));
	const work = join(root, "work");
	mkdirSync(work, { recursive: true });
	await runGit(["init", "-q", "-b", "main"], { cwd: work });
	writeFileSync(join(work, "README.md"), "initial\n");
	await runGit(["add", "."], { cwd: work });
	await runGit(
		["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial"],
		{ cwd: work },
	);
	const bare = join(root, "bare.git");
	await runGit(["clone", "-q", "--bare", work, bare], { cwd: root });
	const runner = await startRunnerServer({
		port: 0,
		token: "runner-token",
		workspaceRoot: join(root, "workspaces"),
	});
	const client = new RemoteRunnerClient({
		baseUrl: `http://127.0.0.1:${runner.port}`,
		token: "runner-token",
	});
	return { runner, client, root, bare };
}

test("runs a remote workspace through the runner", async () => {
	const app = await setup();
	try {
		const workspace = await app.client.createWorkspace({
			jobId: "42",
			repo: "acme/app",
			ref: "main",
			localBranch: "pig/42-test",
			attempt: 1,
			token: "fake",
			remoteUrl: app.bare,
		});
		assert.equal(workspace.workspaceId, "42");
		assert.match(workspace.baseSha, /^[0-9a-f]{40}$/);

		await app.client.write("42", "new.txt", "hello\n");
		assert.deepEqual(await app.client.read("42", "new.txt"), { content: "hello\n" });
		const bash = await app.client.bash("42", "cat new.txt");
		assert.equal(bash.exitCode, 0);
		assert.match(bash.output, /hello/);

		assert.deepEqual(await app.client.changed("42"), { paths: ["new.txt"] });
		const commit = await app.client.commit("42", {
			message: "feat: add new file",
			name: "PiG",
			email: "pig@example.com",
		});
		assert.match(commit.sha ?? "", /^[0-9a-f]{40}$/);
		await app.client.push("42", { branch: "pig/42-test", force: true }, "fake");

		const refs = await runGit(["ls-remote", app.bare], { cwd: app.root });
		assert.match(refs.stdout, /refs\/heads\/pig\/42-test/);
		assert.match((await app.client.head("42")).sha, /^[0-9a-f]{40}$/);

		await app.client.cleanup("42");
		await assert.rejects(
			() => app.client.head("42"),
			(error: unknown) =>
				typeof error === "object" &&
				error !== null &&
				"status" in error &&
				(error as { status: number }).status === 404,
		);
	} finally {
		await app.runner.close();
		rmSync(app.root, { recursive: true, force: true });
	}
});

test("rejects paths outside the workspace", async () => {
	const app = await setup();
	try {
		await app.client.createWorkspace({
			jobId: "43",
			repo: "acme/app",
			ref: "main",
			localBranch: "pig/43-test",
			attempt: 1,
			token: "fake",
			remoteUrl: app.bare,
		});
		await assert.rejects(
			() => app.client.read("43", "../escape"),
			(error: unknown) =>
				typeof error === "object" &&
				error !== null &&
				"status" in error &&
				(error as { status: number }).status === 400,
		);
		await assert.rejects(
			() => app.client.write("43", "/etc/passwd", "nope"),
			(error: unknown) =>
				typeof error === "object" &&
				error !== null &&
				"status" in error &&
				(error as { status: number }).status === 400,
		);
	} finally {
		await app.runner.close();
		rmSync(app.root, { recursive: true, force: true });
	}
});

test("an outbound runner answers tool calls without any inbound port", async () => {
	const { RunnerBridge, OutboundRunnerClient } = await import(
		"../src/durable/outbound-runner.ts"
	);
	let slot: import("../src/durable/outbound-runner.ts").RunnerCall | null = null;
	let delivered = false;
	const bridge = new RunnerBridge({
		now: () => 1_000,
		persist: async (call) => {
			slot = call;
			delivered = false;
		},
		clear: async () => {
			slot = null;
		},
		claim: async () => {
			if (!slot || delivered) return null;
			delivered = true;
			return slot;
		},
		timeoutMs: 5_000,
	});
	const runner = new OutboundRunnerClient(bridge);

	const checkout = runner.createWorkspace({
		jobId: "9",
		repo: "acme/app",
		ref: "main",
		localBranch: "pig/9-demo",
		attempt: 1,
		token: "t",
		remoteUrl: "https://example.invalid/repo.git",
		depth: 1,
	});
	await new Promise((resolve) => setTimeout(resolve, 5));
	const call = await bridge.poll();
	assert.ok(call);
	assert.equal(call.operation, "create-workspace");
	assert.equal(call.workspaceId, null);
	assert.equal(call.args.repo, "acme/app");
	await bridge.complete(call.id, { workspaceId: "9", repoPath: "/tmp/9/repo", baseSha: "abc" }, null);
	assert.deepEqual(await checkout, {
		workspaceId: "9",
		repoPath: "/tmp/9/repo",
		baseSha: "abc",
	});
});

test("refuses to push a workspace whose marker is gone", async () => {
	const app = await setup();
	try {
		const workspace = await app.client.createWorkspace({
			jobId: "5",
			repo: "acme/app",
			ref: "main",
			localBranch: "pig/5-demo",
			attempt: 1,
			token: "t",
			remoteUrl: app.bare,
			depth: 1,
		});
		assert.ok(workspace.baseSha);
		// A missing marker means the checkout is not the one we recorded.
		rmSync(join(app.root, "workspaces", "5", "checkout.json"), { force: true });
		await assert.rejects(
			app.client.push("5", { branch: "pig/5-demo", force: false }, "t"),
			/marker is missing/,
		);
	} finally {
		await app.runner.close();
		rmSync(app.root, { recursive: true, force: true });
	}
});

test("cleaning up a workspace that was never created succeeds", async () => {
	const app = await setup();
	try {
		assert.deepEqual(await app.client.cleanup("never-created"), { ok: true });
	} finally {
		await app.runner.close();
		rmSync(app.root, { recursive: true, force: true });
	}
});

test("retries reporting a finished call without running it again", async () => {
	const { reportCompletion } = await import("../src/runner/session.ts");
	let attempts = 0;
	const reported = await reportCompletion(async () => {
		attempts += 1;
		if (attempts < 3) throw new Error("network");
	});
	assert.equal(reported, true);
	assert.equal(attempts, 3);

	let alwaysFailing = 0;
	const failed = await reportCompletion(async () => {
		alwaysFailing += 1;
		throw new Error("network");
	}, 60);
	assert.equal(failed, false);
	assert.ok(alwaysFailing >= 1);
});

test("outbound WebSocket runner executes pushed calls, reports completion, and reconnects on pong timeout", async () => {
	const { runRunnerSession, runnerWebSocketUrl } = await import("../src/runner/session.ts");
	const { createLogger } = await import("../src/logger.ts");
	assert.equal(
		runnerWebSocketUrl("https://pig.example.com", "acme/app"),
		"wss://pig.example.com/api/runner/connect?repo=acme%2Fapp",
	);
	assert.equal(
		runnerWebSocketUrl("http://127.0.0.1:8787/", "acme/app"),
		"ws://127.0.0.1:8787/api/runner/connect?repo=acme%2Fapp",
	);

	const root = mkdtempSync(join(tmpdir(), "pig-runner-ws-"));
	const work = join(root, "work");
	mkdirSync(work, { recursive: true });
	await runGit(["init", "-q", "-b", "main"], { cwd: work });
	writeFileSync(join(work, "hello.txt"), "from-ws\n");
	await runGit(["add", "."], { cwd: work });
	await runGit(
		["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
		{ cwd: work },
	);
	const bare = join(root, "bare.git");
	await runGit(["clone", "-q", "--bare", work, bare], { cwd: root });

	type Listener = (event?: any) => void;
	const sockets: Array<{
		url: string;
		headers: Record<string, string>;
		sent: string[];
		closed: boolean;
		emit(type: string, event?: unknown): void;
	}> = [];
	const completions: Array<{ repo: string; callId: string; result: unknown; error: string | null }> = [];
	const stop = new AbortController();

	const session = runRunnerSession({
		pigUrl: "https://pig.example.com",
		token: "ws-secret",
		repos: ["acme/app"],
		workspaceRoot: join(root, "workspaces"),
		logger: createLogger("error"),
		signal: stop.signal,
		pingIntervalMs: 30,
		pongTimeoutMs: 40,
		sleep: async () => undefined,
		connectWebSocket: (url, headers) => {
			const listeners = new Map<string, Listener[]>();
			const mock = {
				url,
				headers,
				sent: [] as string[],
				closed: false,
				readyState: 1,
				send(data: string) {
					mock.sent.push(data);
				},
				close(_code?: number, reason?: string) {
					if (mock.closed) return;
					mock.closed = true;
					mock.readyState = 3;
					mock.emit("close", { code: 1000, reason: reason ?? "" });
				},
				addEventListener(type: string, listener: Listener) {
					const list = listeners.get(type) ?? [];
					list.push(listener);
					listeners.set(type, list);
				},
				emit(type: string, event?: unknown) {
					for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
				},
			};
			sockets.push(mock);
			queueMicrotask(() => mock.emit("open"));
			return mock;
		},
		fetch: async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				repo: string;
				callId: string;
				result: unknown;
				error: string | null;
			};
			completions.push(body);
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		},
	});

	try {
		const wait = async (pred: () => boolean) => {
			const deadline = Date.now() + 3_000;
			while (!pred()) {
				if (Date.now() > deadline) throw new Error("timed out waiting for runner WS condition");
				await new Promise((r) => setTimeout(r, 10));
			}
		};

		await wait(() => sockets.length === 1);
		assert.equal(sockets[0]?.url, "wss://pig.example.com/api/runner/connect?repo=acme%2Fapp");
		assert.equal(sockets[0]?.headers.authorization, "Bearer ws-secret");

		// Push create-workspace then read over the open WebSocket.
		sockets[0]?.emit("message", {
			data: JSON.stringify({
				type: "call",
				call: {
					id: "c-1",
					operation: "create-workspace",
					workspaceId: null,
					args: {
						jobId: "ws-1",
						repo: "acme/app",
						ref: "main",
						localBranch: "pig/ws-1",
						attempt: 1,
						token: "fake",
						remoteUrl: bare,
					},
				},
			}),
		});
		await wait(() => completions.length === 1);
		assert.equal(completions[0]?.callId, "c-1");
		assert.equal(completions[0]?.error, null);

		sockets[0]?.emit("message", {
			data: JSON.stringify({
				type: "call",
				call: {
					id: "c-2",
					operation: "read",
					workspaceId: "ws-1",
					args: { path: "hello.txt" },
				},
			}),
		});
		await wait(() => completions.length === 2);
		assert.deepEqual(completions[1]?.result, { content: "from-ws\n" });

		// Without a "pong" response to the heartbeat "ping", the runner closes and reconnects.
		await wait(() => sockets.length >= 2);
		assert.ok(sockets[0]?.sent.includes("ping"));
		assert.equal(sockets[0]?.closed, true);
	} finally {
		stop.abort();
		await session;
		rmSync(root, { recursive: true, force: true });
	}
});
