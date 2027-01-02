import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createRegistry,
	Harness,
	MemoryStorage,
	type SessionEnd,
	type TaskInspection,
	type Wake,
} from "@earendil-works/pi-durable";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	DoRuntimeHost,
	type AlarmedRuntime,
	type DoHostContext,
} from "../src/cloudflare/do-host.ts";
import { handleRunnerModelProxy } from "../src/cloudflare/model-proxy.ts";
import { openDoModels } from "../src/cloudflare/models.ts";
import {
	CLOUDFLARE_PROVIDERS,
	getCloudflareProvider,
} from "../src/cloudflare/providers.ts";
import { createDurableRunnerBridge } from "../src/cloudflare/runner-bridge.ts";
import { handleRunner, handleRunnerComplete } from "../src/cloudflare/runner-complete.ts";
import { handleRepoAdmit, handleWebhook, type WebhookEnv } from "../src/cloudflare/webhook.ts";
import type { CloudflareEnv } from "../src/cloudflare/env.ts";
import { nextAlarmForTasks } from "../src/durable/alarm.ts";
import { createCloudflareRuntime } from "../src/durable/cloudflare-runtime.ts";
import { ModelResolutionError, resolveModel } from "../src/durable/model-resolution.ts";
import { RunnerCallQueueDoc } from "../src/durable/outbound-runner.ts";
import { wrapModelsWithCacheRetention } from "../src/durable/prompt-cache.ts";
import { extractRepository } from "../src/webhooks/extract.ts";
import type { AppConfig } from "../src/config.ts";
import {
	createGitHubClients,
	type GitHubClient,
	type GitHubClients,
} from "../src/github/app.ts";
import type { Logger } from "../src/logger.ts";
import type { AdmissionPlan } from "../src/jobs/admission.ts";
import { planWebhook } from "../src/webhooks/plan.ts";
import { verifyWebhookSignatureWebCrypto } from "../src/webhooks/verify-webcrypto.ts";
import { createNoModels as noModels } from "./support/no-models.ts";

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

	// Requesting an undeclared gateway model reports available gateway models instead of blaming DEEPSEEK_API_KEY.
	await assert.rejects(
		() => resolveModel(models, "gateway/vercel/deepseek/deepseek-v4.1-flash", null),
		(error: unknown) =>
			error instanceof ModelResolutionError &&
			/Available models: gateway\/opendesign\/deepseek-v4\.1-flash/.test(error.message) &&
			!/DEEPSEEK_API_KEY/.test(error.message),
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

test("handleRunner forwards raw body when repo is in query string or header and falls back to JSON body for legacy runners", async () => {
	const forwarded: Array<{
		repoId: string;
		url: string;
		method: string | undefined;
		contentType: string | undefined;
		xPigRepo: string | undefined;
		rawText: string;
	}> = [];
	const env = {
		PIG_RUNNER_TOKEN: "runner-secret",
		REPOS: {
			idFromName: (name: string) => name,
			get: (repoId: string) => ({
				fetch: async (
					input: string,
					init?: {
						method?: string;
						headers?: Record<string, string>;
						body?: RequestInit["body"];
					},
				) => {
					const rawText = init?.body ? await new Response(init.body).text() : "";
					forwarded.push({
						repoId,
						url: input,
						method: init?.method,
						contentType: init?.headers?.["content-type"],
						xPigRepo: init?.headers?.["x-pig-repo"],
						rawText,
					});
					return Response.json({ ok: true });
				},
			}),
		},
	};

	// Unconfigured token returns 404.
	const unconfigured = await handleRunner(
		new Request("https://pig.example/api/runner/complete?repo=acme/app", {
			method: "POST",
			headers: { authorization: "Bearer runner-secret" },
			body: "{}",
		}),
		{ ...env, PIG_RUNNER_TOKEN: undefined },
		"/runner/complete",
	);
	assert.equal(unconfigured.status, 404);

	// Wrong token returns 401.
	const unauth = await handleRunner(
		new Request("https://pig.example/api/runner/complete?repo=acme/app", {
			method: "POST",
			headers: { authorization: "Bearer wrong" },
			body: "{}",
		}),
		env,
		"/runner/complete",
	);
	assert.equal(unauth.status, 401);

	// Invalid repo in query string returns 400 without forwarding.
	const badQueryRepo = await handleRunner(
		new Request("https://pig.example/api/runner/complete?repo=invalid", {
			method: "POST",
			headers: { authorization: "Bearer runner-secret" },
			body: "{}",
		}),
		env,
		"/runner/complete",
	);
	assert.equal(badQueryRepo.status, 400);
	assert.equal(forwarded.length, 0);

	// Query string `?repo=...` forwards the exact raw body bytes without JSON.parse/JSON.stringify.
	// Using non-canonical formatting (whitespace/key order) proves the body was not re-stringified.
	const rawQueryBody = '{  "callId": "c-1",  "repo": "Acme/App",  "result": { "ok": true } }';
	const queryRes = await handleRunner(
		new Request("https://pig.example/api/runner/complete?repo=Acme%2FApp", {
			method: "POST",
			headers: {
				authorization: "Bearer runner-secret",
				"content-type": "application/json",
			},
			body: rawQueryBody,
		}),
		env,
		"/runner/complete",
	);
	assert.equal(queryRes.status, 200);
	assert.equal(forwarded.length, 1);
	assert.equal(forwarded[0]?.repoId, "acme/app");
	assert.equal(forwarded[0]?.xPigRepo, "acme/app");
	assert.equal(forwarded[0]?.url, "https://pig-do/runner/complete");
	assert.equal(forwarded[0]?.rawText, rawQueryBody);

	// Header `x-pig-repo` also forwards the exact raw body bytes without parsing JSON.
	const rawHeaderBody = '{   "callId": "c-2",   "result": null }';
	const headerRes = await handleRunner(
		new Request("https://pig.example/api/runner/complete", {
			method: "POST",
			headers: {
				authorization: "Bearer runner-secret",
				"x-pig-repo": "Acme/HeaderRepo",
				"content-type": "application/json",
			},
			body: rawHeaderBody,
		}),
		env,
		"/runner/complete",
	);
	assert.equal(headerRes.status, 200);
	assert.equal(forwarded.length, 2);
	assert.equal(forwarded[1]?.repoId, "acme/headerrepo");
	assert.equal(forwarded[1]?.xPigRepo, "acme/headerrepo");
	assert.equal(forwarded[1]?.rawText, rawHeaderBody);

	// Legacy runner omits query param and header: falls back to JSON body for `repo`
	// and still forwards the original raw text without re-stringifying.
	const rawLegacyBody = '{   "repo": "Acme/Legacy",   "callId": "c-3", "result": { "done": true } }';
	const legacyRes = await handleRunner(
		new Request("https://pig.example/api/runner/complete", {
			method: "POST",
			headers: {
				authorization: "Bearer runner-secret",
				"content-type": "application/json",
			},
			body: rawLegacyBody,
		}),
		env,
		"/runner/complete",
	);
	assert.equal(legacyRes.status, 200);
	assert.equal(forwarded.length, 3);
	assert.equal(forwarded[2]?.repoId, "acme/legacy");
	assert.equal(forwarded[2]?.rawText, rawLegacyBody);

	// Legacy runner with malformed JSON returns 400.
	const badLegacyRes = await handleRunner(
		new Request("https://pig.example/api/runner/complete", {
			method: "POST",
			headers: { authorization: "Bearer runner-secret" },
			body: "{not-json",
		}),
		env,
		"/runner/complete",
	);
	assert.equal(badLegacyRes.status, 400);
	assert.equal(forwarded.length, 3);
});

test("handleRunner + RepoDurableObject /runner/complete returns 400 for malformed JSON, non-object bodies, and body.repo mismatches", async () => {
	const repoDoSource = readFileSync(new URL("../src/cloudflare/repo-do.ts", import.meta.url), "utf8");
	assert.match(repoDoSource, /handleRunnerComplete\(request,\s*this\.#runnerBridge\)/);

	const completed: Array<{ repoId: string; callId: string; result: unknown; error: string | null }> = [];
	const env = {
		PIG_RUNNER_TOKEN: "runner-secret",
		REPOS: {
			idFromName: (name: string) => name,
			get: (repoId: string) => ({
				fetch: async (
					input: string,
					init?: {
						method?: string;
						headers?: Record<string, string>;
						body?: RequestInit["body"];
					},
				) => {
					const doRequest = new Request(input, {
						method: init?.method ?? "POST",
						...(init?.headers ? { headers: init.headers } : {}),
						...(init?.body !== undefined ? { body: init.body, duplex: "half" as const } : {}),
					} as RequestInit);
					return handleRunnerComplete(doRequest, {
						complete: async (callId, result, error) => {
							completed.push({ repoId, callId, result, error });
							return true;
						},
					});
				},
			}),
		},
	};

	// 1. Malformed JSON on ?repo= fast path returns 400 (not 500).
	const malformedQuery = await handleRunner(
		new Request("https://pig.example/api/runner/complete?repo=acme/app", {
			method: "POST",
			headers: {
				authorization: "Bearer runner-secret",
				"content-type": "application/json",
			},
			body: "{not-json",
		}),
		env,
		"/runner/complete",
	);
	assert.equal(malformedQuery.status, 400);

	// 2. Malformed JSON on x-pig-repo fast path returns 400 (not 500).
	const malformedHeader = await handleRunner(
		new Request("https://pig.example/api/runner/complete", {
			method: "POST",
			headers: {
				authorization: "Bearer runner-secret",
				"x-pig-repo": "acme/app",
				"content-type": "application/json",
			},
			body: "{not-json",
		}),
		env,
		"/runner/complete",
	);
	assert.equal(malformedHeader.status, 400);

	// 3. Non-object JSON payloads (null, array, primitive) return 400.
	for (const nonObjectBody of ["null", "[]", '"hello"', "42"]) {
		const res = await handleRunner(
			new Request("https://pig.example/api/runner/complete?repo=acme/app", {
				method: "POST",
				headers: {
					authorization: "Bearer runner-secret",
					"content-type": "application/json",
				},
				body: nonObjectBody,
			}),
			env,
			"/runner/complete",
		);
		assert.equal(res.status, 400, `expected 400 for body ${nonObjectBody}`);
	}

	// 4. body.repo disagreeing with routed ?repo= returns 400 and does not settle.
	const mismatchQuery = await handleRunner(
		new Request("https://pig.example/api/runner/complete?repo=acme/app", {
			method: "POST",
			headers: {
				authorization: "Bearer runner-secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({ callId: "c-mismatch", repo: "acme/other", result: { ok: true } }),
		}),
		env,
		"/runner/complete",
	);
	assert.equal(mismatchQuery.status, 400);

	// 5. Invalid body.repo type/format when routed via x-pig-repo returns 400.
	const invalidBodyRepo = await handleRunner(
		new Request("https://pig.example/api/runner/complete", {
			method: "POST",
			headers: {
				authorization: "Bearer runner-secret",
				"x-pig-repo": "acme/app",
				"content-type": "application/json",
			},
			body: JSON.stringify({ callId: "c-invalid-repo", repo: "not-a-repo", result: null }),
		}),
		env,
		"/runner/complete",
	);
	assert.equal(invalidBodyRepo.status, 400);
	assert.equal(completed.length, 0);

	// 6. Case-insensitive matching body.repo succeeds with 200.
	const matchingRepo = await handleRunner(
		new Request("https://pig.example/api/runner/complete?repo=Acme%2FApp", {
			method: "POST",
			headers: {
				authorization: "Bearer runner-secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({ callId: "c-ok", repo: "acme/app", result: { done: true } }),
		}),
		env,
		"/runner/complete",
	);
	assert.equal(matchingRepo.status, 200);
	assert.deepEqual(await matchingRepo.json(), { ok: true });
	assert.equal(completed.length, 1);
	assert.equal(completed[0]?.repoId, "acme/app");
	assert.equal(completed[0]?.callId, "c-ok");

	// 7. Omitted body.repo when routed via ?repo= still succeeds with 200.
	const omittedBodyRepo = await handleRunner(
		new Request("https://pig.example/api/runner/complete?repo=acme/app", {
			method: "POST",
			headers: {
				authorization: "Bearer runner-secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({ callId: "c-no-body-repo", result: { done: true } }),
		}),
		env,
		"/runner/complete",
	);
	assert.equal(omittedBodyRepo.status, 200);
	assert.equal(completed.length, 2);
});

function signedWebhookRequest(options: {
	event?: string | null;
	deliveryId?: string | null;
	body: string;
	secret?: string;
	signature?: string | null;
}): Request {
	const buffer = arrayBuffer(options.body);
	const headers: Record<string, string> = {
		"content-type": "application/json",
	};
	const signature =
		options.signature !== undefined ? options.signature : sign(buffer, options.secret ?? SECRET);
	if (signature !== null) {
		headers["x-hub-signature-256"] = signature;
	}
	if (options.event !== undefined && options.event !== null) {
		headers["x-github-event"] = options.event;
	}
	if (options.deliveryId !== undefined && options.deliveryId !== null) {
		headers["x-github-delivery"] = options.deliveryId;
	}
	return new Request("https://pig.example/api/github/webhooks", {
		method: "POST",
		headers,
		body: options.body,
	});
}

function issueCommentPayload(options: {
	body: string;
	repo?: string;
	actor?: string;
	commentId?: number;
} = { body: "@pig fix it" }): Record<string, unknown> {
	return {
		action: "created",
		repository: { full_name: options.repo ?? "Acme/App" },
		installation: { id: 42 },
		issue: {
			number: 7,
			title: "Fix bug",
			body: "Details",
			user: { login: options.actor ?? "alice" },
		},
		comment: {
			id: options.commentId ?? 1001,
			body: options.body,
			user: { login: options.actor ?? "alice", type: "User" },
		},
	};
}

test("handleWebhook pre-filters ignored events without waking RepoDurableObject and routes actionable mentions canonically", async () => {
	const workerSource = readFileSync(new URL("../src/cloudflare/worker.ts", import.meta.url), "utf8");
	assert.match(workerSource, /handleWebhook\(/);

	let idFromNameCalls = 0;
	let getCalls = 0;
	const forwarded: Array<{
		repoId: string;
		url: string;
		method: string | undefined;
		body: { event: string; deliveryId: string; payload: unknown };
	}> = [];

	const makeEnv = (overrides: Partial<WebhookEnv<string>> = {}): WebhookEnv<string> => ({
		PIG_WEBHOOK_SECRET: SECRET,
		REPOS: {
			idFromName: (name: string) => {
				idFromNameCalls += 1;
				return name;
			},
			get: (repoId: string) => {
				getCalls += 1;
				return {
					fetch: async (input, init) => {
						const raw = init?.body ? await new Response(init.body).text() : "{}";
						forwarded.push({
							repoId,
							url: input,
							method: init?.method,
							body: JSON.parse(raw) as { event: string; deliveryId: string; payload: unknown },
						});
						return Response.json({ ok: true, jobId: "1" }, { status: 202 });
					},
				};
			},
		},
		...overrides,
	});

	// Validation errors return 401/400 before touching env.REPOS.
	const badSig = await handleWebhook(
		signedWebhookRequest({
			event: "push",
			deliveryId: "d-bad-sig",
			body: JSON.stringify({ repository: { full_name: "acme/app" } }),
			signature: sign(arrayBuffer("{}"), "wrong-secret"),
		}),
		makeEnv(),
	);
	assert.equal(badSig.status, 401);

	const missingHeaders = await handleWebhook(
		signedWebhookRequest({
			body: JSON.stringify({ repository: { full_name: "acme/app" } }),
		}),
		makeEnv(),
	);
	assert.equal(missingHeaders.status, 400);

	const badJson = await handleWebhook(
		signedWebhookRequest({
			event: "issue_comment",
			deliveryId: "d-bad-json",
			body: "{not-json",
		}),
		makeEnv(),
	);
	assert.equal(badJson.status, 400);

	// Ignored events never invoke env.REPOS.idFromName or env.REPOS.get.
	const ignoredCases: Array<{
		name: string;
		event: string;
		payload: Record<string, unknown>;
		envOverrides?: Partial<WebhookEnv<string>>;
		expectedReason: string;
	}> = [
		{
			name: "push",
			event: "push",
			payload: { repository: { full_name: "acme/app" }, installation: { id: 42 } },
			expectedReason: "event",
		},
		{
			name: "check_run",
			event: "check_run",
			payload: { action: "completed", repository: { full_name: "acme/app" }, installation: { id: 42 } },
			expectedReason: "event",
		},
		{
			name: "unmentioned issue_comment",
			event: "issue_comment",
			payload: issueCommentPayload({ body: "looks good to me" }),
			expectedReason: "no mention",
		},
		{
			name: "disallowed actor",
			event: "issue_comment",
			payload: issueCommentPayload({ body: "@pig fix it", actor: "mallory" }),
			envOverrides: { PIG_ALLOWED_ACTORS: "alice, bob" },
			expectedReason: "actor not allowed",
		},
		{
			name: "unserved repository",
			event: "issue_comment",
			payload: issueCommentPayload({ body: "@pig fix it", repo: "other/repo" }),
			envOverrides: { PIG_REPOS: "acme/app" },
			expectedReason: "repo not served",
		},
	];

	for (const tc of ignoredCases) {
		const res = await handleWebhook(
			signedWebhookRequest({
				event: tc.event,
				deliveryId: `d-${tc.name}`,
				body: JSON.stringify(tc.payload),
			}),
			makeEnv(tc.envOverrides),
		);
		assert.equal(res.status, 202, `expected 202 for ${tc.name}`);
		assert.deepEqual(await res.json(), {
			ok: true,
			jobId: null,
			ignored: tc.expectedReason,
		});
	}

	assert.equal(idFromNameCalls, 0);
	assert.equal(getCalls, 0);
	assert.equal(forwarded.length, 0);

	// Valid @pig mention routes to the canonical lowercased repository Durable Object.
	const mentionPayload = issueCommentPayload({
		body: "@pig fix the parser",
		repo: "Acme/App",
		actor: "alice",
	});
	const admitted = await handleWebhook(
		signedWebhookRequest({
			event: "issue_comment",
			deliveryId: "d-admit-1",
			body: JSON.stringify(mentionPayload),
		}),
		makeEnv({
			PIG_ALLOWED_ACTORS: "alice",
			PIG_REPOS: "acme/app",
		}),
	);
	assert.equal(admitted.status, 202);
	assert.deepEqual(await admitted.json(), { ok: true, jobId: "1" });
	assert.equal(idFromNameCalls, 1);
	assert.equal(getCalls, 1);
	assert.equal(forwarded.length, 1);
	assert.equal(forwarded[0]?.repoId, "acme/app");
	assert.equal(forwarded[0]?.url, "https://pig-do/admit");
	assert.equal(forwarded[0]?.method, "POST");
	const forwardedBody = forwarded[0]?.body as Record<string, unknown>;
	assert.equal("payload" in forwardedBody, false, "must not re-serialize raw webhook payload");
	assert.equal(forwardedBody.event, "issue_comment");
	assert.equal(forwardedBody.deliveryId, "d-admit-1");
	const forwardedAdmission = forwardedBody.admission as AdmissionPlan;
	assert.equal(forwardedAdmission.installationId, 42);
	assert.equal(forwardedAdmission.repo, "acme/app");
	assert.equal(forwardedAdmission.jobKind, "work");
	assert.equal(forwardedAdmission.chained, true);
	assert.equal(forwardedAdmission.request.kind, "work");
	assert.equal(forwardedAdmission.request.actor, "alice");
	assert.equal(forwardedAdmission.request.instructions, "the parser");
});

test("handleRepoAdmit routes pre-planned admissions without calling runtime.admit, supports legacy payload fallback, and rejects malformed bodies", async () => {
	const planned = planWebhook(
		"issue_comment",
		issueCommentPayload({ body: "@pig fix the parser", repo: "acme/app", actor: "alice" }),
		"pig",
		1_700_000_000_000,
	);
	assert.equal(planned.kind, "admit");

	const admitCalls: unknown[] = [];
	const admitPlannedCalls: unknown[] = [];
	const stubRuntime = {
		admit: async (input: unknown) => {
			admitCalls.push(input);
			return { status: 202, body: { ok: true, jobId: "legacy-1" } };
		},
		admitPlanned: async (input: unknown) => {
			admitPlannedCalls.push(input);
			return { status: 202, body: { ok: true, jobId: "planned-1" } };
		},
	};

	// Pre-planned admission routes directly to admitPlanned and never invokes admit/planWebhook.
	const plannedRes = await handleRepoAdmit(
		new Request("https://pig-do/admit", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-planned-1",
				admission: planned.admission,
			}),
		}),
		stubRuntime,
	);
	assert.equal(plannedRes.status, 202);
	assert.deepEqual(await plannedRes.json(), { ok: true, jobId: "planned-1" });
	assert.equal(admitPlannedCalls.length, 1);
	assert.equal(admitCalls.length, 0);
	assert.deepEqual(admitPlannedCalls[0], {
		event: "issue_comment",
		deliveryId: "d-planned-1",
		admission: planned.admission,
	});

	// Legacy rolling-deploy payload body falls back to runtime.admit.
	const rawPayload = issueCommentPayload({ body: "@pig help" });
	const legacyRes = await handleRepoAdmit(
		new Request("https://pig-do/admit", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-legacy-1",
				payload: rawPayload,
			}),
		}),
		stubRuntime,
	);
	assert.equal(legacyRes.status, 202);
	assert.deepEqual(await legacyRes.json(), { ok: true, jobId: "legacy-1" });
	assert.equal(admitCalls.length, 1);
	assert.deepEqual(admitCalls[0], {
		event: "issue_comment",
		deliveryId: "d-legacy-1",
		payload: rawPayload,
	});

	// Malformed or missing fields return HTTP 400.
	const badBodies: Array<{ name: string; raw: string }> = [
		{ name: "invalid JSON", raw: "{not-json" },
		{ name: "non-object JSON", raw: "[]" },
		{ name: "missing event", raw: JSON.stringify({ deliveryId: "d-1", admission: planned.admission }) },
		{ name: "missing deliveryId", raw: JSON.stringify({ event: "issue_comment", admission: planned.admission }) },
		{ name: "missing admission and payload", raw: JSON.stringify({ event: "issue_comment", deliveryId: "d-1" }) },
		{ name: "null admission", raw: JSON.stringify({ event: "issue_comment", deliveryId: "d-1", admission: null }) },
		{
			name: "missing repo in admission",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: { ...planned.admission, repo: "" },
			}),
		},
		{
			name: "mismatched request.kind",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: { ...planned.admission, jobKind: "control" },
			}),
		},
		{
			name: "missing request",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: { ...planned.admission, request: null },
			}),
		},
		{
			name: "malformed trigger (missing fields)",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: {
					...planned.admission,
					request: { ...planned.admission.request, trigger: {} },
				},
			}),
		},
		{
			name: "malformed trigger.reviewComment",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: {
					...planned.admission,
					request: {
						...planned.admission.request,
						trigger: {
							...planned.admission.request.trigger,
							reviewComment: { id: 1, path: "a.ts", line: "bad", body: "x" },
						},
					},
				},
			}),
		},
		{
			name: "malformed source (issue missing number)",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: {
					...planned.admission,
					request: {
						...planned.admission.request,
						source: { type: "issue", title: "Fix bug" },
					},
				},
			}),
		},
		{
			name: "malformed work request (missing instructions)",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: {
					...planned.admission,
					request: { ...planned.admission.request, instructions: undefined },
				},
			}),
		},
		{
			name: "malformed work request (invalid target)",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: {
					...planned.admission,
					request: { ...planned.admission.request, target: "invalid" },
				},
			}),
		},
		{
			name: "malformed review request (issue anchor)",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: {
					...planned.admission,
					jobKind: "review",
					request: {
						...planned.admission.request,
						kind: "review",
						auto: false,
						headSha: null,
						focus: null,
					},
				},
			}),
		},
		{
			name: "malformed control request (invalid action)",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: {
					...planned.admission,
					jobKind: "control",
					request: {
						...planned.admission.request,
						kind: "control",
						action: "unknown",
						message: null,
					},
				},
			}),
		},
		{
			name: "malformed intent request (missing text)",
			raw: JSON.stringify({
				event: "issue_comment",
				deliveryId: "d-1",
				admission: {
					...planned.admission,
					jobKind: "intent",
					request: {
						...planned.admission.request,
						kind: "intent",
					},
				},
			}),
		},
	];
	for (const tc of badBodies) {
		const res = await handleRepoAdmit(
			new Request("https://pig-do/admit", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: tc.raw,
			}),
			stubRuntime,
		);
		assert.equal(res.status, 400, `expected 400 for ${tc.name}`);
	}
	assert.equal(admitPlannedCalls.length, 1);
	assert.equal(admitCalls.length, 1);
});

test("handleWebhook -> handleRepoAdmit enforces host constraints without a coding host and deduplicates deliveries", async () => {
	const comments = new Map<number, string>();
	let nextCommentId = 1;
	const octokit = {
		repos: {
			get: async () => ({
				data: { full_name: "acme/app", default_branch: "main", archived: false },
			}),
			getContent: async () => {
				throw Object.assign(new Error("HTTP 404"), { status: 404 });
			},
			getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }),
		},
		issues: {
			createComment: async (params: { body: string }) => {
				const id = nextCommentId++;
				comments.set(id, params.body);
				return { data: { id } };
			},
			updateComment: async (params: { comment_id: number; body: string }) => {
				comments.set(params.comment_id, params.body);
				return { data: { id: params.comment_id } };
			},
		},
	} as unknown as GitHubClient;
	const clients: GitHubClients = {
		app: octokit,
		installation: () => octokit,
	};
	const logger: Logger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => logger,
	};
	const config: AppConfig = {
		appId: 1,
		privateKey: "unused",
		webhookSecret: SECRET,
		appSlug: "pig",
		port: 0,
		databasePath: ":memory:",
		workspaceRoot: "/tmp/pig-test",
		model: undefined,
		thinking: undefined,
		tablePrefix: "pig_",
		jobTimeoutMs: 60_000,
		logLevel: "error",
		adminToken: undefined,
		allowedActors: [],
		servedRepos: [],
		modelGateway: null,
		decisionModel: undefined,
	};
	const runtime = await createCloudflareRuntime({
		storage: new MemoryStorage(),
		config,
		clients,
		logger,
		models: noModels(),
	});

	let admitCalled = false;
	const guardedRuntime = {
		admit: async () => {
			admitCalled = true;
			throw new Error("runtime.admit must not be called for pre-planned admissions");
		},
		admitPlanned: runtime.admitPlanned,
	};

	const env: WebhookEnv<string> = {
		PIG_WEBHOOK_SECRET: SECRET,
		PIG_APP_SLUG: "pig",
		REPOS: {
			idFromName: (name) => name,
			get: () => ({
				fetch: (input, init) =>
					handleRepoAdmit(
						new Request(input, {
							...(init?.method !== undefined ? { method: init.method } : {}),
							...(init?.headers !== undefined ? { headers: init.headers } : {}),
							...(init?.body !== undefined ? { body: init.body } : {}),
						}),
						guardedRuntime,
					),
			}),
		},
	};

	try {
		// Work command on orchestration-only host becomes a control notice via filterAdmission.
		const workBody = JSON.stringify(issueCommentPayload({ body: "@pig fix the parser" }));
		const first = await handleWebhook(
			signedWebhookRequest({ event: "issue_comment", deliveryId: "d-e2e-1", body: workBody }),
			env,
		);
		assert.equal(first.status, 202);
		const firstJson = (await first.json()) as { ok: boolean; jobId: string };
		assert.equal(firstJson.ok, true);
		assert.ok(firstJson.jobId);
		assert.equal(admitCalled, false);

		// Replaying the same delivery returns duplicate: true and the same jobId.
		const replay = await handleWebhook(
			signedWebhookRequest({ event: "issue_comment", deliveryId: "d-e2e-1", body: workBody }),
			env,
		);
		assert.equal(replay.status, 202);
		assert.deepEqual(await replay.json(), { ok: true, jobId: firstJson.jobId, duplicate: true });

		await runtime.harness.waitForTask(Number(firstJson.jobId) as never, BACKGROUND_CONTEXT);
		const jobs = await runtime.listJobs("acme/app", 10);
		assert.equal(jobs.length, 1);
		assert.equal(jobs[0]?.kind, "control");

		// Automatic PR review on orchestration-only host is ignored by filterAdmission.
		const prPayload = {
			action: "opened",
			repository: { full_name: "acme/app" },
			installation: { id: 42 },
			pull_request: {
				number: 11,
				title: "Large PR",
				draft: false,
				user: { login: "alice", type: "User" },
				head: { sha: "abc123" },
			},
		};
		const autoReview = await handleWebhook(
			signedWebhookRequest({
				event: "pull_request",
				deliveryId: "d-e2e-pr-1",
				body: JSON.stringify(prPayload),
			}),
			env,
		);
		assert.equal(autoReview.status, 202);
		assert.deepEqual(await autoReview.json(), {
			ok: true,
			jobId: null,
			ignored: "coding jobs are not supported on this host",
		});
		assert.equal(admitCalled, false);
	} finally {
		await runtime.shutdown();
	}
});

test("DoRuntimeHost manages startup, failure aborts, requireRuntime(), and alarm rescheduling", async () => {
	const events: string[] = [];
	const alarms: Array<number | Date | "deleted"> = [];
	const aborts: Array<string | undefined> = [];
	let blockPromise: Promise<unknown> | null = null;
	let releaseInit!: () => void;
	const initGate = new Promise<void>((resolve) => {
		releaseInit = resolve;
	});
	let resolveClosed!: (end: SessionEnd) => void;
	const closed = new Promise<SessionEnd>((resolve) => {
		resolveClosed = resolve;
	});

	let nextAlarmValue: number | undefined = 1_700_000_000_000;
	const fakeRuntime: AlarmedRuntime & { id: string } = {
		id: "rt-1",
		nextAlarm: async () => {
			events.push("nextAlarm");
			return nextAlarmValue;
		},
		wake: (): Wake => {
			events.push("wake");
			return { active: false, at: 1_600_000_000_000 };
		},
		resume: () => {
			events.push("resume");
		},
		closed,
	};

	const ctx: DoHostContext = {
		storage: {
			setAlarm: async (scheduledTime) => {
				events.push("setAlarm");
				alarms.push(scheduledTime);
			},
			deleteAlarm: async () => {
				events.push("deleteAlarm");
				alarms.push("deleted");
			},
		},
		blockConcurrencyWhile: <T>(callback: () => Promise<T>): Promise<T> => {
			events.push("blockConcurrencyWhile");
			const promise = callback();
			blockPromise = promise;
			return promise;
		},
		abort: (reason) => {
			aborts.push(reason);
		},
	};

	const host = new DoRuntimeHost({
		ctx,
		label: "PiG",
		recoveryMs: 30_000,
		initialize: async () => {
			events.push("initialize:start");
			await initGate;
			events.push("initialize:done");
			return fakeRuntime;
		},
	});

	// Before initialization finishes, requireRuntime() throws with the host label.
	assert.throws(() => host.requireRuntime(), /PiG runtime is not initialized/);

	releaseInit();
	assert.ok(blockPromise);
	await blockPromise;

	assert.equal(host.requireRuntime(), fakeRuntime);
	assert.deepEqual(events, [
		"blockConcurrencyWhile",
		"initialize:start",
		"initialize:done",
		"wake",
		"setAlarm",
		"resume",
	]);
	assert.deepEqual(alarms, [1_600_000_000_000]);

	// alarm() reschedules via nextAlarm() and calls resume().
	await host.alarm();
	assert.deepEqual(alarms, [1_600_000_000_000, 1_700_000_000_000]);
	assert.equal(events.at(-1), "resume");

	// When nextAlarm() returns undefined, alarm() deletes the alarm and resumes.
	nextAlarmValue = undefined;
	await host.alarm();
	assert.deepEqual(alarms, [1_600_000_000_000, 1_700_000_000_000, "deleted"]);

	// runtime.closed resolving with kind: "failed" aborts the DO context.
	assert.deepEqual(aborts, []);
	resolveClosed({ kind: "failed", error: new Error("boom") } as SessionEnd);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(aborts, ["PiG harness failed"]);

	// Clean session shutdown does not call ctx.abort().
	const cleanAborts: Array<string | undefined> = [];
	let cleanBlock: Promise<unknown> | null = null;
	let resolveCleanClosed!: (end: SessionEnd) => void;
	const cleanHost = new DoRuntimeHost({
		ctx: {
			storage: {
				setAlarm: async () => {},
				deleteAlarm: async () => {},
			},
			blockConcurrencyWhile: <T>(cb: () => Promise<T>): Promise<T> => {
				const p = cb();
				cleanBlock = p;
				return p;
			},
			abort: (reason) => cleanAborts.push(reason),
		},
		label: "iLink",
		initialize: async () => ({
			nextAlarm: async () => undefined,
			wake: () => ({ active: false }),
			resume: () => {},
			closed: new Promise<SessionEnd>((resolve) => {
				resolveCleanClosed = resolve;
			}),
		}),
	});
	await cleanBlock;
	assert.ok(cleanHost.requireRuntime());
	resolveCleanClosed({ kind: "closed" } as SessionEnd);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(cleanAborts, []);

	// Both DOs compose DoRuntimeHost and RepoDurableObject has no #dispatchSocketCursor.
	const repoDoSource = readFileSync(new URL("../src/cloudflare/repo-do.ts", import.meta.url), "utf8");
	const ilinkDoSource = readFileSync(new URL("../src/cloudflare/ilink-do.ts", import.meta.url), "utf8");
	assert.match(repoDoSource, /new DoRuntimeHost\(/);
	assert.match(ilinkDoSource, /new DoRuntimeHost\(/);
	assert.doesNotMatch(repoDoSource, /#dispatchSocketCursor/);
});

test("DoRuntimeHost defers startup past constructor assignment and runs afterInitialize with requireRuntime() before alarm arming and resume()", async () => {
	const events: string[] = [];
	const alarms: Array<number | Date | "deleted"> = [];
	let blockPromise: Promise<unknown> | null = null;
	let releaseAfterInit!: () => void;
	const afterInitGate = new Promise<void>((resolve) => {
		releaseAfterInit = resolve;
	});
	let markAfterInitStarted!: () => void;
	const afterInitStarted = new Promise<void>((resolve) => {
		markAfterInitStarted = resolve;
	});
	const fakeRuntime: AlarmedRuntime & { id: string } = {
		id: "rt-after-init",
		nextAlarm: async () => undefined,
		wake: (): Wake => {
			events.push("wake");
			return { active: false, at: 1_650_000_000_000 };
		},
		resume: () => {
			events.push("resume");
		},
		closed: new Promise<SessionEnd>(() => {}),
	};

	let hostRef: DoRuntimeHost<typeof fakeRuntime> | undefined;
	let sawAssignedHostInInitialize = false;
	let runtimeSeenInAfterInitialize: typeof fakeRuntime | null = null;

	hostRef = new DoRuntimeHost({
		ctx: {
			storage: {
				setAlarm: async (scheduledTime) => {
					events.push("setAlarm");
					alarms.push(scheduledTime);
				},
				deleteAlarm: async () => {
					events.push("deleteAlarm");
					alarms.push("deleted");
				},
			},
			blockConcurrencyWhile: <T>(callback: () => Promise<T>): Promise<T> => {
				events.push("blockConcurrencyWhile");
				const promise = callback();
				blockPromise = promise;
				return promise;
			},
			abort: () => {},
		},
		label: "PiG",
		initialize: async () => {
			events.push("initialize");
			sawAssignedHostInInitialize = hostRef !== undefined;
			return fakeRuntime;
		},
		afterInitialize: async (runtime) => {
			events.push("afterInitialize:start");
			assert.equal(runtime, fakeRuntime);
			runtimeSeenInAfterInitialize = hostRef!.requireRuntime();
			markAfterInitStarted();
			await afterInitGate;
			events.push("afterInitialize:done");
		},
	});

	// initialize() must not run synchronously during new DoRuntimeHost().
	assert.deepEqual(events, ["blockConcurrencyWhile"]);

	// Wait until afterInitialize is actively awaiting its gate.
	await afterInitStarted;
	assert.equal(sawAssignedHostInInitialize, true);
	assert.equal(runtimeSeenInAfterInitialize, fakeRuntime);
	assert.equal(hostRef.requireRuntime(), fakeRuntime);
	// Alarm arming and resume() must not happen until afterInitialize resolves.
	assert.deepEqual(events, ["blockConcurrencyWhile", "initialize", "afterInitialize:start"]);
	assert.deepEqual(alarms, []);

	releaseAfterInit();
	assert.ok(blockPromise);
	await blockPromise;

	assert.deepEqual(events, [
		"blockConcurrencyWhile",
		"initialize",
		"afterInitialize:start",
		"afterInitialize:done",
		"wake",
		"setAlarm",
		"resume",
	]);
	assert.deepEqual(alarms, [1_650_000_000_000]);
});

test("createDurableRunnerBridge strips secrets from storage, restores on claim, and mutates queue with shallow copies", async () => {
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: noModels(), registry: createRegistry() },
		BACKGROUND_CONTEXT,
	);
	let nowMs = 1_000;
	let persistedNotifications = 0;
	let resolveBothPersisted!: () => void;
	const bothPersisted = new Promise<void>((resolve) => {
		resolveBothPersisted = resolve;
	});
	const bridge = createDurableRunnerBridge({
		getHarness: () => harness,
		now: () => {
			nowMs += 10;
			return nowMs;
		},
		onCallPersisted: () => {
			persistedNotifications += 1;
			if (persistedNotifications === 2) resolveBothPersisted();
		},
	});

	try {
		const callerArgs1: Record<string, unknown> = {
			repo: "acme/app",
			gitToken: "ghs_secret_git_token",
			token: "ghs_secret_api_token",
			nested: { ref: "main" },
		};
		const callerArgs2: Record<string, unknown> = {
			briefId: "brief-2",
		};

		const pending1 = bridge.call("run-brief", callerArgs1, { timeoutMs: 5_000 });
		const pending2 = bridge.call("cancel-brief", callerArgs2, { timeoutMs: 5_000 });
		await bothPersisted;
		assert.equal(persistedNotifications, 2);

		// Caller args must not be mutated when secrets are stripped.
		assert.equal(callerArgs1.gitToken, "ghs_secret_git_token");
		assert.equal(callerArgs1.token, "ghs_secret_api_token");

		// Persisted RunnerCallQueueDoc must never contain the raw tokens.
		const snapshotAfterPersist = await harness.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
		assert.ok(snapshotAfterPersist);
		const records = Object.values(snapshotAfterPersist.calls);
		assert.equal(records.length, 2);
		const persisted1 = records.find((r) => r.operation === "run-brief");
		assert.ok(persisted1);
		assert.equal(persisted1.deliveredAt, null);
		assert.equal((persisted1.args as Record<string, unknown>).gitToken, "");
		assert.equal((persisted1.args as Record<string, unknown>).token, "");
		assert.equal(JSON.stringify(snapshotAfterPersist).includes("ghs_secret_"), false);

		// Claiming returns the oldest call with ephemeral secrets restored and marks deliveredAt.
		const claimed1 = await bridge.claimNextCall();
		assert.ok(claimed1);
		assert.equal(claimed1.operation, "run-brief");
		assert.equal(claimed1.args.gitToken, "ghs_secret_git_token");
		assert.equal(claimed1.args.token, "ghs_secret_api_token");

		const snapshotAfterClaim1 = await harness.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
		assert.ok(snapshotAfterClaim1);
		assert.notEqual(snapshotAfterClaim1.calls[claimed1.id]?.deliveredAt, null);

		// Second call is still queued and claimable.
		const claimed2 = await bridge.claimNextCall();
		assert.ok(claimed2);
		assert.equal(claimed2.operation, "cancel-brief");
		assert.deepEqual(claimed2.args, { briefId: "brief-2" });
		assert.equal(await bridge.claimNextCall(), null);

		// Completing both calls resolves their promises and clears them from storage.
		assert.equal(await bridge.complete(claimed1.id, { ok: 1 }, null), true);
		assert.equal(await bridge.complete(claimed2.id, { ok: 2 }, null), true);
		assert.deepEqual(await pending1, { ok: 1 });
		assert.deepEqual(await pending2, { ok: 2 });

		const snapshotAfterClear = await harness.snapshot(RunnerCallQueueDoc, BACKGROUND_CONTEXT);
		assert.ok(snapshotAfterClear);
		assert.deepEqual(snapshotAfterClear.calls, {});
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("openDoModels skips process.env writes when directProviders is empty and seeds when directProviders are supplied", () => {
	const saved = new Map<string, string | undefined>();
	for (const { envKey } of CLOUDFLARE_PROVIDERS) {
		saved.set(envKey, process.env[envKey]);
		delete process.env[envKey];
	}

	try {
		const env = makeCloudflareEnv({
			PIG_MODEL_GATEWAY: JSON.stringify({
				baseUrl: "https://gateway.example/v1",
				apiKey: "sk-gw",
				models: ["test/model"],
			}),
			ANTHROPIC_API_KEY: "sk-ant-test",
			OPENAI_API_KEY: "sk-openai-test",
			DEEPSEEK_API_KEY: "sk-deepseek-test",
			GEMINI_API_KEY: "sk-gemini-test",
			OPENROUTER_API_KEY: "sk-openrouter-test",
		});

		// Default (gateway-only, empty directProviders): process.env remains untouched.
		openDoModels(env);
		for (const { envKey } of CLOUDFLARE_PROVIDERS) {
			assert.equal(process.env[envKey], undefined, `expected ${envKey} not to be written to process.env`);
		}

		// With explicit directProviders: process.env is seeded before the factory runs.
		let seenInFactory: string | undefined;
		openDoModels(env, {
			directProviders: [
				() => {
					seenInFactory = process.env.OPENAI_API_KEY;
					return fauxProvider({ models: [{ id: "direct-1" }] }).provider;
				},
			],
		});
		assert.equal(seenInFactory, "sk-openai-test");
		assert.equal(process.env.ANTHROPIC_API_KEY, "sk-ant-test");
		assert.equal(process.env.DEEPSEEK_API_KEY, "sk-deepseek-test");
		assert.equal(process.env.GEMINI_API_KEY, "sk-gemini-test");
		assert.equal(process.env.OPENROUTER_API_KEY, "sk-openrouter-test");
	} finally {
		for (const [envKey, value] of saved) {
			if (value === undefined) delete process.env[envKey];
			else process.env[envKey] = value;
		}
	}
});

test("CLOUDFLARE_PROVIDERS is the shared catalog for models and model-proxy", async () => {
	assert.deepEqual(
		CLOUDFLARE_PROVIDERS.map((p) => p.id),
		["anthropic", "openai", "deepseek", "google", "openrouter"],
	);
	assert.equal(getCloudflareProvider("constructor"), undefined);
	assert.equal(getCloudflareProvider("toString"), undefined);
	assert.equal(getCloudflareProvider("google")?.envKey, "GEMINI_API_KEY");
	assert.equal(getCloudflareProvider("google")?.authHeaderName, "x-goog-api-key");
	assert.equal(getCloudflareProvider("google")?.bearer, false);

	const forwardedHeaders: Array<{ url: string; headers: Headers }> = [];
	const response = await handleRunnerModelProxy(
		new Request("https://pig.example/api/runner/model-proxy/google/v1beta/models", {
			method: "GET",
			headers: { "x-goog-api-key": "runner-token" },
		}),
		{
			PIG_RUNNER_TOKEN: "runner-token",
			GEMINI_API_KEY: "gem-real-key",
		},
		new URL("https://pig.example/api/runner/model-proxy/google/v1beta/models"),
		async (input, init) => {
			forwardedHeaders.push({
				url: String(input),
				headers: new Headers(init?.headers),
			});
			return new Response(JSON.stringify({ models: [] }), { status: 200 });
		},
	);
	assert.equal(response.status, 200);
	assert.equal(forwardedHeaders.length, 1);
	assert.equal(
		forwardedHeaders[0]?.url,
		"https://generativelanguage.googleapis.com/v1beta/models",
	);
	assert.equal(forwardedHeaders[0]?.headers.get("x-goog-api-key"), "gem-real-key");
});

test("Cloudflare runtime pre-validates dispatches, caches installation IDs, and warms cache from admitPlanned", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		publicKeyEncoding: { type: "spki", format: "pem" },
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
	});
	let nowMs = 1_700_000_000_000;
	let installationLookups = 0;

	const clients = createGitHubClients(
		{ appId: 123, privateKey },
		undefined,
		{
			now: () => nowMs,
			installationIdTtlMs: 60_000,
			fetch: async (input, init) => {
				const url = new URL(String(input));
				if (url.pathname === "/repos/acme/app/installation") {
					installationLookups += 1;
					return Response.json({ id: 42 });
				}
				if (url.pathname === "/repos/acme/warm/installation") {
					installationLookups += 1;
					return Response.json({ id: 77 });
				}
				if (url.pathname.endsWith("/access_tokens") && init?.method === "POST") {
					return Response.json({
						token: "ghs_cf_test",
						expires_at: new Date(nowMs + 60 * 60 * 1000).toISOString(),
					});
				}
				if (url.pathname.endsWith("/collaborators/alice/permission")) {
					return Response.json({ permission: "write" });
				}
				return Response.json({ ok: true });
			},
		},
	);
	const logger: Logger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => logger,
	};
	const config: AppConfig = {
		appId: 123,
		privateKey,
		webhookSecret: SECRET,
		appSlug: "pig",
		port: 0,
		databasePath: ":memory:",
		workspaceRoot: "/tmp/pig-test",
		model: undefined,
		thinking: undefined,
		tablePrefix: "pig_",
		jobTimeoutMs: 60_000,
		logLevel: "error",
		adminToken: undefined,
		allowedActors: ["alice"],
		servedRepos: ["acme/app", "acme/warm"],
		modelGateway: null,
		decisionModel: undefined,
	};
	const runtime = await createCloudflareRuntime({
		storage: new MemoryStorage(),
		config,
		clients,
		logger,
		models: noModels(),
		now: () => nowMs,
	});
	try {
		// Invalid and expired dispatches issue 0 GitHub installation lookups.
		const invalid = await runtime.dispatch({
			capability: "pig.work",
			params: { repo: "acme/app" },
			dispatchKey: "cf-invalid",
			actor: "alice",
			receivedAt: nowMs,
			notAfter: null,
		});
		assert.equal(invalid.status, 400);
		assert.equal(installationLookups, 0);

		const expired = await runtime.dispatch({
			capability: "pig.cancel",
			params: { repo: "acme/app" },
			dispatchKey: "cf-expired",
			actor: "alice",
			receivedAt: nowMs,
			notAfter: nowMs - 1,
		});
		assert.equal(expired.status, 410);
		assert.equal(installationLookups, 0);

		// First valid dispatch resolves once; duplicate and second valid dispatch reuse cache.
		const first = await runtime.dispatch({
			capability: "pig.cancel",
			params: { repo: "acme/app" },
			dispatchKey: "cf-valid-1",
			actor: "alice",
			receivedAt: nowMs,
			notAfter: null,
		});
		assert.equal(first.status, 202);
		assert.equal(installationLookups, 1);

		const duplicate = await runtime.dispatch({
			capability: "pig.cancel",
			params: { repo: "acme/app" },
			dispatchKey: "cf-valid-1",
			actor: "alice",
			receivedAt: nowMs,
			notAfter: null,
		});
		assert.equal(duplicate.status, 202);
		assert.equal(duplicate.body.duplicate, true);
		assert.equal(installationLookups, 1);

		const second = await runtime.dispatch({
			capability: "pig.cancel",
			params: { repo: "acme/app" },
			dispatchKey: "cf-valid-2",
			actor: "alice",
			receivedAt: nowMs,
			notAfter: null,
		});
		assert.equal(second.status, 202);
		assert.equal(installationLookups, 1);

		// admitPlanned warms the installation cache for acme/warm so dispatch needs 0 lookups.
		const planned = planWebhook(
			"issue_comment",
			{
				action: "created",
				repository: { full_name: "acme/warm" },
				installation: { id: 77 },
				issue: { number: 3, title: "t", body: "b", user: { login: "alice" } },
				comment: { id: 99, body: "@pig help", user: { login: "alice", type: "User" } },
			},
			"pig",
			nowMs,
			["alice"],
			["acme/app", "acme/warm"],
		);
		assert.equal(planned.kind, "admit");
		if (planned.kind !== "admit") throw new Error("expected admit");
		const admitted = await runtime.admitPlanned({
			event: "issue_comment",
			deliveryId: "cf-warm-webhook",
			admission: planned.admission,
		});
		assert.equal(admitted.status, 202);

		const warmDispatch = await runtime.dispatch({
			capability: "pig.cancel",
			params: { repo: "acme/warm" },
			dispatchKey: "cf-warm-dispatch",
			actor: "alice",
			receivedAt: nowMs,
			notAfter: null,
		});
		assert.equal(warmDispatch.status, 202);
		assert.equal(installationLookups, 1);
	} finally {
		await runtime.shutdown();
	}
});
