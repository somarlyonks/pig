import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TaskInspection } from "@earendil-works/pi-durable";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openDoModels } from "../src/cloudflare/models.ts";
import { handleRunner, handleRunnerComplete } from "../src/cloudflare/runner-complete.ts";
import { handleWebhook, type WebhookEnv } from "../src/cloudflare/webhook.ts";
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
	assert.deepEqual(forwarded[0]?.body, {
		event: "issue_comment",
		deliveryId: "d-admit-1",
		payload: mentionPayload,
	});
});
