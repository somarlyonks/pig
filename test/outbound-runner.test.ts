import { test } from "node:test";
import assert from "node:assert/strict";
import {
	RunnerBridge,
	OutboundRunnerClient,
	type RunnerCall,
} from "../src/durable/outbound-runner.ts";

/** A stand-in for the Durable Object's storage slot. */
function slot() {
	let current: RunnerCall | null = null;
	let delivered = false;
	return {
		persist: async (call: RunnerCall) => {
			current = call;
			delivered = false;
		},
		clear: async () => {
			current = null;
			delivered = false;
		},
		claim: async () => {
			if (!current || delivered) return null;
			delivered = true;
			return current;
		},
		peek: () => current,
	};
}

async function tick(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 5));
}

test("carries a tool call to a polling runner and back", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000 });
	const runner = new OutboundRunnerClient(bridge);

	const pending = runner.read("42", "src/index.ts");
	await tick();

	const call = await bridge.poll();
	assert.ok(call, "the runner should receive the call");
	assert.equal(call.operation, "read");
	assert.equal(call.workspaceId, "42");
	assert.deepEqual(call.args, { path: "src/index.ts" });
	assert.equal(await bridge.poll(), null, "the same call is never delivered twice");

	await bridge.complete(call.id, { content: "export {}" }, null);
	assert.deepEqual(await pending, { content: "export {}" });
	assert.equal(store.peek(), null, "the slot is cleared once settled");
});

test("surfaces a runner error to the caller", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000 });
	const runner = new OutboundRunnerClient(bridge);

	const pending = runner.bash("7", "npm test");
	await tick();
	const call = await bridge.poll();
	assert.ok(call);
	assert.equal(call.operation, "bash");
	await bridge.complete(call.id, null, "edit target must occur exactly once");
	await assert.rejects(pending, /exactly once/);
});

test("times out when the runner never answers", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000, timeoutMs: 20 });
	await assert.rejects(bridge.call("head", {}, "1"), /did not answer head within/);
	assert.equal(store.peek(), null);
});

test("ignores a completion for a call nobody is waiting on", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000 });
	assert.equal(await bridge.complete("missing", null, "late"), false);
	assert.equal(await bridge.complete("missing", null, null), false);
});

test("maps every runner operation onto the wire", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000, timeoutMs: 2_000 });
	const runner = new OutboundRunnerClient(bridge);
	const seen: string[] = [];

	// Claim synchronously: the call is persisted before the runner would poll.
	for (const start of [
		() => runner.write("1", "a.txt", "x"),
		() => runner.edit("1", "a.txt", [{ oldText: "x", newText: "y" }]),
		() => runner.list("1", "."),
		() => runner.changed("1"),
		() => runner.revertWorkflows("1", [".github/workflows/ci.yml"]),
		() => runner.commit("1", { message: "m", name: "n", email: "e" }),
		() => runner.resetConfig("1", "acme/app"),
		() => runner.cleanup("1"),
	]) {
		const pending = start();
		await tick();
		const call = await bridge.poll();
		assert.ok(call);
		seen.push(call.operation);
		await bridge.complete(call.id, {}, null);
		await pending;
	}

	assert.deepEqual(seen, [
		"write",
		"edit",
		"list",
		"changed",
		"revert-workflows",
		"commit",
		"reset-config",
		"cleanup",
	]);
});

test("never dispatches a call the runner already received", async () => {
	const { takeCallForDispatch, staleCall, emptyRunnerCall } = await import(
		"../src/durable/outbound-runner.ts"
	);
	const fresh = {
		callId: "c1",
		operation: "commit",
		workspaceId: "w",
		args: { message: "m" },
		createdAt: 1,
		deliveredAt: null,
	};
	assert.equal(emptyRunnerCall(fresh), false);
	assert.deepEqual(takeCallForDispatch(fresh), {
		id: "c1",
		operation: "commit",
		workspaceId: "w",
		args: { message: "m" },
	});

	// Once handed to the runner, its outcome is unknown until it answers. Commit
	// and push are not idempotent, so it must never be sent twice.
	const delivered = { ...fresh, deliveredAt: 2 };
	assert.equal(takeCallForDispatch(delivered), null);
	assert.deepEqual(staleCall(delivered), {
		callId: "c1",
		operation: "commit",
		delivered: true,
	});

	const empty = { ...fresh, callId: "" };
	assert.equal(emptyRunnerCall(empty), true);
	assert.equal(takeCallForDispatch(empty), null);
	assert.equal(staleCall(empty), null);
});

test("a call that cannot be persisted fails immediately", async () => {
	const bridge = new RunnerBridge({
		now: () => 1_000,
		persist: async () => {
			throw new Error("storage is unavailable");
		},
		clear: async () => undefined,
		claim: async () => null,
		timeoutMs: 60_000,
	});
	const started = Date.now();
	await assert.rejects(bridge.call("commit", { message: "m" }, "1"), /storage is unavailable/);
	// The 60s wait must not be what the caller waits for.
	assert.ok(Date.now() - started < 1_000);
	assert.equal(bridge.pending, 0);
});

test("a waiting poll wakes as soon as a call is persisted", async () => {
	const store = slot();
	const bridge = new RunnerBridge({ ...store, now: () => 1_000 });
	const waiting = bridge.waitForCall(5_000);
	const started = Date.now();
	const pending = bridge.call("head", {}, "1");
	const call = await bridge.poll();
	assert.ok(call);
	await bridge.complete(call.id, { sha: "abc" }, null);
	await pending;
	await waiting;
	assert.ok(Date.now() - started < 1_000, "the poll should not wait out its timeout");
});

test("notifies onCallPersisted immediately after persisting a call", async () => {
	const store = slot();
	let persistedNotifications = 0;
	const bridge = new RunnerBridge({
		...store,
		now: () => 1_000,
		onCallPersisted: () => {
			persistedNotifications += 1;
			void bridge.poll().then((call) => {
				if (call) return bridge.complete(call.id, { sha: "deadbeef" }, null);
			});
		},
	});
	const result = await bridge.call("head", {}, "1");
	assert.deepEqual(result, { sha: "deadbeef" });
	assert.equal(persistedNotifications, 1);
});
