import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	MemoryStorage,
	type ConversationId,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { harnessSettings } from "../src/durable/harness-policy.ts";
import { runConversationTurn } from "../src/durable/conversation-run.ts";
import { serializeBriefModel } from "../src/durable/runner-brief.ts";
import { textResult } from "../src/durable/tools.ts";
import { RunnerBriefStore } from "../src/runner/brief-store.ts";
import {
	ConversationExecutor,
	SandboxRegistry,
} from "../src/runner/conversation-executor.ts";
import { RunnerReviewGitDoc } from "../src/runner/docs.ts";
import type { BriefSandbox } from "../src/runner/sandbox.ts";

function fakeSandbox(label: string): BriefSandbox {
	return {
		id: label,
		mode: "readonly",
		exec: async () => ({ output: label, exitCode: 0, truncated: false }),
		close: async () => {},
	};
}

test("SandboxRegistry supports scoped bind, lookup, safe unbind, and clear", () => {
	const registry = new SandboxRegistry();
	const convId = 7 as ConversationId;
	const ac1 = new AbortController();
	const ac2 = new AbortController();
	const sb1 = fakeSandbox("first");
	const sb2 = fakeSandbox("second");

	assert.equal(registry.lookup(convId), undefined);

	const unbind1 = registry.bind(convId, { sandbox: sb1, signal: ac1.signal });
	assert.equal(registry.lookup(convId)?.sandbox, sb1);

	// Re-binding the same conversation ID supersedes the previous binding;
	// calling the old unbind must not remove the newer binding.
	const unbind2 = registry.bind(convId, { sandbox: sb2, signal: ac2.signal });
	unbind1();
	assert.equal(registry.lookup(convId)?.sandbox, sb2);

	unbind2();
	assert.equal(registry.lookup(convId), undefined);

	registry.bind(convId, { sandbox: sb1, signal: ac1.signal });
	registry.clear();
	assert.equal(registry.lookup(convId), undefined);
});

test("ConversationExecutor creates, binds sandbox, resumes conversation, and unbinds on finish", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();

	const sandboxes = new SandboxRegistry();
	const observedSandboxes: Array<BriefSandbox | undefined> = [];

	const probeTool = defineTool({
		name: "probe_sandbox",
		description: "Checks active sandbox binding",
		parameters: { type: "object", properties: {}, additionalProperties: false } as const,
		replay: "safe",
		execute: async (_args, api) => {
			observedSandboxes.push(sandboxes.lookup(api.conversationId)?.sandbox);
			return textResult("probed");
		},
	});
	const ext = defineExtension({ name: "test.probe", tools: [probeTool] });
	const registry = createRegistry();
	registry.install(ext);

	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: harnessSettings({ streamTimeoutMs: 60_000 }),
			env: () => new NodeExecutionEnv({ cwd: process.cwd() }),
			now: () => Date.now(),
		},
		BACKGROUND_CONTEXT,
	);
	harness.resume();

	try {
		const store = new RunnerBriefStore(harness);
		const executor = new ConversationExecutor({
			harness,
			store,
			sandboxes,
			mutableModels: null,
			pigUrl: undefined,
			token: "test-token",
		});

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("probe_sandbox", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("First run complete"),
		]);

		let initCalls = 0;
		const sb = fakeSandbox("vm-1");
		const ac = new AbortController();
		const first = await executor.run({
			briefId: "brief-exec-1",
			kind: "work",
			cwd: process.cwd(),
			prompt: "Run probe",
			instructions: "Use probe_sandbox.",
			model: serializeBriefModel(model, null),
			maxTurns: 4,
			timeoutMs: 10_000,
			signal: ac.signal,
			extensions: [ext],
			sandbox: sb,
			initConversation: async (tx, conversationId) => {
				initCalls++;
				const gitDoc = await tx.doc(RunnerReviewGitDoc, conversationId);
				gitDoc.mirrorDir = "/tmp/mirror";
			},
		});

		assert.equal(first.status, "done");
		assert.equal(first.finalText, "First run complete");
		assert.ok(first.conversationId !== undefined);
		assert.equal(initCalls, 1);
		assert.deepEqual(observedSandboxes, [sb]);
		// Sandbox binding must be cleaned up after run completes.
		assert.equal(sandboxes.lookup(first.conversationId), undefined);

		const gitDoc = await harness.snapshot(
			RunnerReviewGitDoc,
			first.conversationId,
			BACKGROUND_CONTEXT,
		);
		assert.equal(gitDoc?.mirrorDir, "/tmp/mirror");

		// Re-running the same briefId resumes the existing conversation without re-initializing.
		const second = await executor.run({
			briefId: "brief-exec-1",
			kind: "work",
			cwd: process.cwd(),
			prompt: "Run probe",
			instructions: "Use probe_sandbox.",
			model: serializeBriefModel(model, null),
			maxTurns: 4,
			timeoutMs: 10_000,
			signal: ac.signal,
			extensions: [ext],
			initConversation: async () => {
				initCalls++;
			},
		});
		assert.equal(second.status, "done");
		assert.equal(second.conversationId, first.conversationId);
		assert.equal(initCalls, 1);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("ConversationExecutor delegates unanswered turns to onUnansweredTurn (recovered and follow-up turn)", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();

	const noopTool = defineTool({
		name: "noop",
		description: "No-op tool",
		parameters: { type: "object", properties: {}, additionalProperties: false } as const,
		replay: "safe",
		execute: async () => textResult("ok"),
	});
	const ext = defineExtension({ name: "test.noop", tools: [noopTool] });
	const registry = createRegistry();
	registry.install(ext);

	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: harnessSettings({ streamTimeoutMs: 60_000 }),
			env: () => new NodeExecutionEnv({ cwd: process.cwd() }),
			now: () => Date.now(),
		},
		BACKGROUND_CONTEXT,
	);
	harness.resume();

	try {
		const store = new RunnerBriefStore(harness);
		const sandboxes = new SandboxRegistry();
		const executor = new ConversationExecutor({
			harness,
			store,
			sandboxes,
			mutableModels: null,
			pigUrl: undefined,
			token: "test-token",
		});

		// Case 1: onUnansweredTurn returns "recovered"
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("noop", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("noop", {})], { stopReason: "toolUse" }),
		]);
		const recovered = await executor.run({
			briefId: "brief-unanswered-recovered",
			kind: "review",
			cwd: process.cwd(),
			prompt: "Inspect",
			instructions: "Inspect code.",
			model: serializeBriefModel(model, null),
			maxTurns: 1,
			timeoutMs: 10_000,
			signal: new AbortController().signal,
			extensions: [ext],
			onUnansweredTurn: async ({ turn }) => {
				assert.equal(turn.reason, "turn_limit");
				return { kind: "recovered", finalText: "Recovered from prior tool call" };
			},
		});
		assert.equal(recovered.status, "done");
		assert.equal(recovered.finalText, "Recovered from prior tool call");
		assert.ok(recovered.conversationId !== undefined);

		// Case 2: onUnansweredTurn runs a follow-up turn and returns { kind: "turn", turn }
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("noop", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Wrapped up after turn limit"),
		]);
		const wrapped = await executor.run({
			briefId: "brief-unanswered-wrapup",
			kind: "review",
			cwd: process.cwd(),
			prompt: "Inspect",
			instructions: "Inspect code.",
			model: serializeBriefModel(model, null),
			maxTurns: 1,
			timeoutMs: 10_000,
			signal: new AbortController().signal,
			extensions: [ext],
			onUnansweredTurn: async (ctx) => {
				await ctx.conversation.configure({ maxTurns: 2 }, BACKGROUND_CONTEXT);
				const nextTurn = await runConversationTurn({
					conversation: ctx.conversation,
					content: "Finish now",
					requestId: "brief:brief-unanswered-wrapup:wrapup",
					whenBusy: "reject",
					timeoutMs: 5_000,
					signal: ctx.signal,
					context: BACKGROUND_CONTEXT,
				});
				return { kind: "turn", turn: nextTurn };
			},
		});
		assert.equal(wrapped.status, "done");
		assert.equal(wrapped.finalText, "Wrapped up after turn limit");
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});
