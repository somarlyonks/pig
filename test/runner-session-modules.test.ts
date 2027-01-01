import { test } from "node:test";
import assert from "node:assert/strict";
import { createLogger } from "../src/logger.ts";
import { BriefRuntimeOwner, reportCompletion } from "../src/runner/call-handler.ts";
import { reconcileRepoList, RepoSocketPool } from "../src/runner/repo-pool.ts";
import {
	describeError,
	ReconnectBackoff,
	runRepoSocket,
} from "../src/runner/repo-socket.ts";
import type { RunnerBriefExecutorHandle } from "../src/runner/brief-runtime.ts";
import { createMockWebSocketFactory, waitFor } from "./support/mock-runner-socket.ts";

test("reportCompletion stops retrying immediately when its AbortSignal aborts", async () => {
	// Already aborted: never invokes post.
	const alreadyAborted = new AbortController();
	alreadyAborted.abort();
	let called = 0;
	const immediate = await reportCompletion(
		async () => {
			called += 1;
		},
		120_000,
		alreadyAborted.signal,
	);
	assert.equal(immediate, false);
	assert.equal(called, 0);

	// Aborted during retry backoff sleep: resolves promptly without waiting for retryForMs.
	const controller = new AbortController();
	let attempts = 0;
	const startedAt = Date.now();
	const pending = reportCompletion(
		async () => {
			attempts += 1;
			throw new Error("network down");
		},
		120_000,
		controller.signal,
	);
	await waitFor(() => attempts >= 1);
	controller.abort();
	const reported = await pending;
	const elapsedMs = Date.now() - startedAt;
	assert.equal(reported, false);
	assert.equal(attempts, 1);
	assert.ok(elapsedMs < 200, `expected prompt abort exit, took ${elapsedMs}ms`);
});

test("BriefRuntimeOwner handles lazy single-flight init, retry on error, borrowed runtime, and idempotent close", async () => {
	let closeCalls = 0;
	const borrowed: RunnerBriefExecutorHandle = {
		runBrief: async () => ({ status: "completed", result: null, error: null }) as never,
		cancelBrief: async () => ({ cancelled: false }),
		close: async () => {
			closeCalls += 1;
		},
	};
	let openCalls = 0;
	const borrowedOwner = new BriefRuntimeOwner({
		workspaceRoot: "/tmp/ws",
		pigUrl: "https://pig.example.com",
		token: "tok",
		logger: createLogger("error"),
		briefRuntime: borrowed,
		openRuntime: async () => {
			openCalls += 1;
			return borrowed as never;
		},
	});
	assert.equal(await borrowedOwner.get(), borrowed);
	await borrowedOwner.close();
	assert.equal(openCalls, 0);
	assert.equal(closeCalls, 0, "borrowed runtime must not be closed by owner");

	// Lazy single-flight open + retry after failure + idempotent close.
	let ownedCloses = 0;
	const ownedHandle: RunnerBriefExecutorHandle = {
		runBrief: async () => ({ status: "completed", result: null, error: null }) as never,
		cancelBrief: async () => ({ cancelled: false }),
		close: async () => {
			ownedCloses += 1;
		},
	};
	let attempt = 0;
	const owner = new BriefRuntimeOwner({
		workspaceRoot: "/tmp/ws",
		pigUrl: "https://pig.example.com",
		token: "tok",
		logger: createLogger("error"),
		openRuntime: async () => {
			attempt += 1;
			if (attempt === 1) throw new Error("transient open error");
			return ownedHandle as never;
		},
	});
	await assert.rejects(() => owner.get(), /transient open error/);
	const [first, second] = await Promise.all([owner.get(), owner.get()]);
	assert.equal(first, ownedHandle);
	assert.equal(second, ownedHandle);
	assert.equal(attempt, 2, "concurrent get() calls share one open()");
	await Promise.all([owner.close(), owner.close()]);
	assert.equal(ownedCloses, 1, "close() is idempotent");
});

test("describeError reuses errorMessage while preserving plain WebSocket error event messages", () => {
	assert.equal(describeError(new Error("boom")), "boom");
	assert.equal(describeError({ message: "socket hung up" }), "socket hung up");
	assert.equal(describeError({ message: 404 }), "404");
	assert.equal(describeError("raw string"), "raw string");
	assert.equal(describeError(null), "null");
});

test("ReconnectBackoff escalates normal and superseded delays and resets after settled window", () => {
	const backoff = new ReconnectBackoff(60_000);

	// Normal disconnects escalate up to 30s and reset once a connection opens.
	assert.equal(backoff.nextDelay({ opened: false, openDurationMs: 0, closeReason: "" }), 1_000);
	assert.equal(backoff.nextDelay({ opened: false, openDurationMs: 0, closeReason: "" }), 2_000);
	assert.equal(backoff.nextDelay({ opened: false, openDurationMs: 0, closeReason: "" }), 4_000);
	assert.equal(backoff.nextDelay({ opened: true, openDurationMs: 10, closeReason: "" }), 1_000);

	// Superseded disconnects escalate from 15s up to 300s cap.
	assert.equal(
		backoff.nextDelay({ opened: true, openDurationMs: 0, closeReason: "superseded" }),
		15_000,
	);
	assert.equal(
		backoff.nextDelay({ opened: true, openDurationMs: 5_000, closeReason: "superseded" }),
		30_000,
	);
	assert.equal(
		backoff.nextDelay({ opened: true, openDurationMs: 5_000, closeReason: "superseded" }),
		60_000,
	);
	assert.equal(
		backoff.nextDelay({ opened: true, openDurationMs: 5_000, closeReason: "superseded" }),
		120_000,
	);
	assert.equal(
		backoff.nextDelay({ opened: true, openDurationMs: 5_000, closeReason: "superseded" }),
		240_000,
	);
	assert.equal(
		backoff.nextDelay({ opened: true, openDurationMs: 5_000, closeReason: "superseded" }),
		300_000,
	);
	assert.equal(
		backoff.nextDelay({ opened: true, openDurationMs: 5_000, closeReason: "superseded" }),
		300_000,
	);

	// Surviving the settling window resets superseded backoff back to the 15s floor.
	assert.equal(
		backoff.nextDelay({ opened: true, openDurationMs: 60_000, closeReason: "superseded" }),
		15_000,
	);
});

test("runRepoSocket reconnects on pong timeout without starting runRunnerSession", async () => {
	const { sockets, connectWebSocket } = createMockWebSocketFactory();
	const controller = new AbortController();
	const delays: number[] = [];

	const loop = runRepoSocket({
		repo: "acme/app",
		baseUrl: "https://pig.example.com",
		authHeader: "Bearer secret",
		signal: controller.signal,
		logger: createLogger("error"),
		connectWebSocket,
		pingIntervalMs: 15,
		pongTimeoutMs: 25,
		sleep: async (ms) => {
			delays.push(ms);
		},
		handleCall: async () => {},
	});

	try {
		await waitFor(() => sockets.length >= 2);
		assert.ok(sockets[0]?.sent.includes("ping"));
		assert.equal(sockets[0]?.closed, true);
		assert.equal(sockets[0]?.closeCode, 4000);
		assert.equal(sockets[0]?.closeReason, "pong timeout");
		assert.deepEqual(delays, [1_000]);
	} finally {
		controller.abort();
		await loop;
	}
});

test("detaching a repository during reconnect backoff resolves immediately without waiting for backoff", async () => {
	const { sockets, connectWebSocket } = createMockWebSocketFactory({
		autoOpen: false,
		emitCloseOnClose: false,
		onConnect: (mock) => {
			queueMicrotask(() => {
				mock.emit("open");
				// Superseded triggers a 15,000ms reconnect sleep using default abort-aware sleep.
				mock.emit("close", { code: 1000, reason: "superseded" });
			});
		},
	});

	const pool = new RepoSocketPool({
		logger: createLogger("error"),
		runRepo: (repo, signal) =>
			runRepoSocket({
				repo,
				baseUrl: "https://pig.example.com",
				authHeader: "Bearer secret",
				signal,
				logger: createLogger("error"),
				connectWebSocket,
				handleCall: async () => {},
			}),
	});

	pool.attach("acme/app");
	await waitFor(() => sockets.length === 1);
	// Give the microtask close event a tick to enter the 15,000ms superseded backoff sleep.
	await new Promise((resolve) => setTimeout(resolve, 20));

	const startedAt = Date.now();
	pool.detach("acme/app", "list");
	await pool.settle();
	const elapsedMs = Date.now() - startedAt;

	assert.equal(pool.has("acme/app"), false);
	assert.ok(elapsedMs < 300, `expected detach during backoff to settle promptly, took ${elapsedMs}ms`);
});

test("reconcileRepoList retains existing repos on partial lists and detaches on subsequent complete lists", () => {
	const initial = reconcileRepoList([], ["acme/app", "acme/gone"], true);
	assert.deepEqual(initial, {
		serving: ["acme/app", "acme/gone"],
		added: ["acme/app", "acme/gone"],
		removed: [],
		partial: false,
	});

	// Partial list adds acme/new without detaching acme/gone or shrinking serving.
	const partial = reconcileRepoList(initial.serving, ["acme/app", "acme/new"], false);
	assert.deepEqual(partial, {
		serving: ["acme/app", "acme/gone", "acme/new"],
		added: ["acme/new"],
		removed: [],
		partial: true,
	});

	// Next complete list detaches acme/gone because partial retained it in serving.
	const complete = reconcileRepoList(partial.serving, ["acme/app", "acme/new"], true);
	assert.deepEqual(complete, {
		serving: ["acme/app", "acme/new"],
		added: [],
		removed: ["acme/gone"],
		partial: false,
	});
});

test("RepoSocketPool entry-ownership retirement keeps a returning repository tracked", async () => {
	const releases: Array<() => void> = [];
	const signals: AbortSignal[] = [];

	const pool = new RepoSocketPool({
		logger: createLogger("error"),
		runRepo: (_repo, signal) => {
			signals.push(signal);
			return new Promise<void>((resolve) => {
				releases.push(resolve);
			});
		},
	});

	pool.attach("acme/app");
	assert.equal(pool.size, 1);
	assert.equal(signals[0]?.aborted, false);

	// Detach while the first loop is still settling, then re-attach immediately.
	pool.detach("acme/app", "list");
	assert.equal(signals[0]?.aborted, true);
	assert.equal(pool.has("acme/app"), false);

	pool.attach("acme/app");
	assert.equal(pool.size, 1);
	assert.equal(signals[1]?.aborted, false);

	// First loop finishes settling; it must NOT retire the second entry.
	releases[0]?.();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(pool.has("acme/app"), true, "new entry must remain tracked after old entry settles");

	// Detaching now must abort the second entry.
	pool.detach("acme/app", "list");
	assert.equal(signals[1]?.aborted, true);
	releases[1]?.();
	await pool.settle();
	assert.equal(pool.size, 0);
});
