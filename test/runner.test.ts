import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createLogger } from "../src/logger.ts";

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

test("outbound WebSocket runner executes pushed brief calls, reports completion, and reconnects on pong timeout", async () => {
	const { runRunnerSession, runnerWebSocketUrl } = await import("../src/runner/session.ts");
	const { RunnerBriefRuntime } = await import("../src/runner/brief-runtime.ts");
	type RunnerSocket = import("../src/runner/session.ts").RunnerSocket;
	assert.equal(
		runnerWebSocketUrl("https://pig.example.com", "acme/app"),
		"wss://pig.example.com/api/runner/connect?repo=acme%2Fapp",
	);
	assert.equal(
		runnerWebSocketUrl("http://127.0.0.1:8787/", "acme/app"),
		"ws://127.0.0.1:8787/api/runner/connect?repo=acme%2Fapp",
	);

	const root = mkdtempSync(join(tmpdir(), "pig-runner-ws-"));
	const models = createModels();
	models.setProvider(fauxProvider({ models: [{ id: "faux-1" }] }).provider);
	const briefRuntime = await RunnerBriefRuntime.open({
		workspaceRoot: join(root, "workspaces"),
		token: "ws-secret",
		logger: createLogger("error"),
		storage: new MemoryStorage(),
		models,
	});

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
		briefRuntime,
		connectWebSocket: (url, headers) => {
			const listeners = new Map<string, ((event: never) => void)[]>();
			const mock = {
				url,
				headers,
				sent: [] as string[],
				closed: false,
				readyState: 1,
				send: (data: string) => {
					mock.sent.push(data);
				},
				close: (code?: number, reason?: string) => {
					mock.closed = true;
					for (const listener of listeners.get("close") ?? []) {
						listener({ code, reason } as never);
					}
				},
				addEventListener: (type: string, listener: (event: never) => void) => {
					listeners.set(type, [...(listeners.get(type) ?? []), listener]);
				},
				emit: (type: string, event?: unknown) => {
					for (const listener of listeners.get(type) ?? []) listener(event as never);
				},
			};
			sockets.push(mock);
			queueMicrotask(() => mock.emit("open"));
			return mock as unknown as RunnerSocket;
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

		// A pushed cancellation never touches the network beyond the completion report.
		sockets[0]?.emit("message", {
			data: JSON.stringify({
				type: "call",
				call: {
					id: "c-1",
					operation: "cancel-brief",
					workspaceId: null,
					args: { briefId: "job-1:a1" },
				},
			}),
		});
		await wait(() => completions.length === 1);
		assert.equal(completions[0]?.callId, "c-1");
		assert.equal(completions[0]?.error, null);

		// An unsupported operation is reported as an error instead of silently ignored.
		sockets[0]?.emit("message", {
			data: JSON.stringify({
				type: "call",
				call: { id: "c-2", operation: "create-workspace", workspaceId: null, args: {} },
			}),
		});
		await wait(() => completions.length === 2);
		assert.match(completions[1]?.error ?? "", /Unsupported runner operation/);

		// Without a "pong" response to the heartbeat "ping", the runner closes and reconnects.
		await wait(() => sockets.length >= 2);
		assert.ok(sockets[0]?.sent.includes("ping"));
		assert.equal(sockets[0]?.closed, true);
	} finally {
		stop.abort();
		await session;
		await briefRuntime.close().catch(() => undefined);
		rmSync(root, { recursive: true, force: true });
	}
});
