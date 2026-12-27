import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TaskInspection } from "@earendil-works/pi-durable";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openDoModels } from "../src/cloudflare/models.ts";
import type { CloudflareEnv } from "../src/cloudflare/env.ts";
import { nextAlarmForTasks } from "../src/durable/alarm.ts";
import { ModelResolutionError, resolveModel } from "../src/durable/model-resolution.ts";
import { wrapModelsWithCacheRetention } from "../src/durable/prompt-cache.ts";
import { extractRepository } from "../src/webhooks/extract.ts";
import { verifyWebhookSignatureWebCrypto } from "../src/webhooks/verify-webcrypto.ts";

const SECRET = "cloudflare-secret";

function arrayBuffer(text: string): ArrayBuffer {
	const bytes = new TextEncoder().encode(text);
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function sign(body: ArrayBuffer, secret = SECRET): string {
	return `sha256=${createHmac("sha256", secret).update(new Uint8Array(body)).digest("hex")}`;
}

test("verifies webhook signatures with WebCrypto", async () => {
	const body = arrayBuffer('{"action":"created"}');
	assert.equal(await verifyWebhookSignatureWebCrypto(SECRET, body, sign(body)), true);
	assert.equal(await verifyWebhookSignatureWebCrypto(SECRET, body, sign(body, "wrong")), false);
	assert.equal(await verifyWebhookSignatureWebCrypto(SECRET, body, null), false);
	assert.equal(await verifyWebhookSignatureWebCrypto(SECRET, body, "sha256=nope"), false);
	assert.equal(
		await verifyWebhookSignatureWebCrypto(SECRET, body, sign(body).toUpperCase()),
		false,
	);
});

test("extracts the repository key from a webhook payload", () => {
	assert.equal(
		extractRepository({ repository: { full_name: "acme/app" } }),
		"acme/app",
	);
	// The payload is routed by the same key admission stores, so the extraction
	// folds it rather than handing the Durable Object a second spelling.
	assert.equal(
		extractRepository({ repository: { full_name: "Acme/APP" } }),
		"acme/app",
	);
	assert.equal(extractRepository({ repository: {} }), null);
	assert.equal(extractRepository({ repository: { full_name: "invalid" } }), null);
	assert.equal(extractRepository({ repository: { full_name: "../.." } }), null);
	assert.equal(extractRepository(null), null);
	assert.equal(extractRepository("text"), null);
});

function inspection(kind: string, status: string, until?: number): TaskInspection {
	const state =
		kind === "sleeping"
			? { kind, until: until ?? 0, checkpoint: {} }
			: { kind, checkpoint: {} };
	return {
		state,
		record: {
			id: 1,
			state: { status, ...(until === undefined ? {} : { until }) },
			abortRequested: false,
		},
	} as unknown as TaskInspection;
}

test("projects sleeping and runnable tasks onto one alarm", () => {
	const now = 1_000_000;
	const recovery = 60_000;
	assert.equal(nextAlarmForTasks([], now, recovery), undefined);
	assert.equal(
		nextAlarmForTasks([inspection("sleeping", "sleeping", now + 5_000)], now, recovery),
		now + 5_000,
	);
	assert.equal(
		nextAlarmForTasks([inspection("pending", "pending")], now, recovery),
		now + recovery,
	);
	assert.equal(
		nextAlarmForTasks([inspection("running", "running")], now, recovery),
		now + recovery,
	);
	assert.equal(
		nextAlarmForTasks([inspection("waiting", "waiting")], now, recovery),
		undefined,
	);
	assert.equal(
		nextAlarmForTasks(
			[
				inspection("sleeping", "sleeping", now + 30_000),
				inspection("running", "running"),
				inspection("blocked", "pending"),
			],
			now,
			recovery,
		),
		now + 30_000,
	);
	assert.equal(
		nextAlarmForTasks([inspection("sleeping", "sleeping", now - 1)], now, recovery),
		now + recovery,
	);
});

function makeCloudflareEnv(overrides: Partial<CloudflareEnv> = {}): CloudflareEnv {
	return {
		REPOS: {} as CloudflareEnv["REPOS"],
		PIG_GITHUB_APP_ID: "1",
		PIG_GITHUB_PRIVATE_KEY: "unused",
		PIG_WEBHOOK_SECRET: "unused",
		...overrides,
	};
}

test("openDoModels builds a lean gateway-only registry by default and supports explicit direct providers", async () => {
	const gatewayEnv = makeCloudflareEnv({
		PIG_MODEL_GATEWAY: JSON.stringify({
			baseUrl: "https://gateway.example/v1",
			apiKey: "sk-gw",
			models: ["opendesign/deepseek-v4.1-flash"],
		}),
		// DEEPSEEK_API_KEY may also be set for web_search/web_fetch alongside a gateway.
		DEEPSEEK_API_KEY: "sk-deepseek-web",
	});
	const models = openDoModels(gatewayEnv);
	assert.deepEqual(
		models.getProviders().map((provider) => provider.id),
		["gateway"],
	);
	const resolved = await resolveModel(models, "gateway/opendesign/deepseek-v4.1-flash", "high");
	assert.deepEqual(resolved.ref, {
		provider: "gateway",
		modelId: "opendesign/deepseek-v4.1-flash",
	});
	assert.equal(resolved.thinking, "high");

	// Requesting an unbundled direct provider surfaces an actionable ModelResolutionError.
	await assert.rejects(
		() => resolveModel(models, "deepseek/deepseek-chat", null),
		(error: unknown) =>
			error instanceof ModelResolutionError &&
			/DEEPSEEK_API_KEY/.test(error.message) &&
			/@earendil-works\/pi-ai\/providers\/deepseek/.test(error.message),
	);

	// Explicitly enabled direct providers are registered alongside gateway.
	const withDirect = openDoModels(gatewayEnv, {
		directProviders: [() => fauxProvider({ models: [{ id: "direct-1" }] }).provider],
	});
	assert.deepEqual(
		withDirect.getProviders().map((provider) => provider.id),
		["faux", "gateway"],
	);
	const directResolved = await resolveModel(withDirect, "faux/direct-1", null);
	assert.deepEqual(directResolved.ref, { provider: "faux", modelId: "direct-1" });
});

test("RepoDurableObject and IlinkDurableObject share openDoModels and surface ModelResolutionError for unbundled direct providers", async () => {
	const repoDoSource = readFileSync(new URL("../src/cloudflare/repo-do.ts", import.meta.url), "utf8");
	const ilinkDoSource = readFileSync(new URL("../src/cloudflare/ilink-do.ts", import.meta.url), "utf8");
	assert.match(repoDoSource, /openDoModels\(this\.env\)/);
	assert.match(ilinkDoSource, /openDoModels\(this\.env\)/);
	assert.doesNotMatch(repoDoSource, /providers\/all|createModelRuntime/);
	assert.doesNotMatch(ilinkDoSource, /providers\/all|createModelRuntime/);

	const env = makeCloudflareEnv({
		OPENAI_API_KEY: "sk-openai-test",
	});
	const models = openDoModels(env);
	assert.deepEqual(models.getProviders(), []);

	// Both RepoDurableObject ("short") and IlinkDurableObject ("long-when-supported")
	// wrap openDoModels() with wrapModelsWithCacheRetention().
	const repoModels = wrapModelsWithCacheRetention(models, "short");
	const ilinkModels = wrapModelsWithCacheRetention(models, "long-when-supported");

	for (const wrapped of [repoModels, ilinkModels]) {
		await assert.rejects(
			() => resolveModel(wrapped, "openai/gpt-5", null),
			(error: unknown) =>
				error instanceof ModelResolutionError &&
				/OPENAI_API_KEY/.test(error.message) &&
				/@earendil-works\/pi-ai\/providers\/openai/.test(error.message),
		);
		await assert.rejects(
			() => resolveModel(wrapped, null, null),
			(error: unknown) =>
				error instanceof ModelResolutionError &&
				/OPENAI_API_KEY/.test(error.message) &&
				/@earendil-works\/pi-ai\/providers\/openai/.test(error.message),
		);
	}
});
