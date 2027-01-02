import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { createAppJwtSigner } from "../src/github/auth.ts";
import {
	classifyGitHubError,
	createGitHubClients,
	GitHubRequestError,
	InstallationIdCache,
} from "../src/github/app.ts";
import {
	createGitHubClient,
	MAX_PAGINATION_PAGES,
	runWithConcurrency,
} from "../src/github/client.ts";
import type { Logger } from "../src/logger.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function generateRsaKeyPair(type: "pkcs1" | "pkcs8"): { publicKey: string; privateKey: string } {
	const { publicKey, privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		publicKeyEncoding: { type: "spki", format: "pem" },
		privateKeyEncoding: { type, format: "pem" },
	});
	return { publicKey, privateKey };
}

function decodeJwtPart(segment: string): Record<string, unknown> {
	const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
	const json = Buffer.from(padded, "base64").toString("utf8");
	return JSON.parse(json) as Record<string, unknown>;
}

function verifyRs256Jwt(token: string, publicKeyPem: string): {
	header: Record<string, unknown>;
	payload: Record<string, unknown>;
} {
	const parts = token.split(".");
	assert.equal(parts.length, 3, "JWT must have 3 dot-separated segments");
	const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
	const signingInput = Buffer.from(`${headerPart}.${payloadPart}`, "utf8");
	const signature = Buffer.from(signaturePart.replace(/-/g, "+").replace(/_/g, "/"), "base64");
	const ok = verify("RSA-SHA256", signingInput, publicKeyPem, signature);
	assert.equal(ok, true, "JWT RS256 signature must verify against the RSA public key");
	return {
		header: decodeJwtPart(headerPart),
		payload: decodeJwtPart(payloadPart),
	};
}

function stripJsoncComments(source: string): string {
	let out = "";
	let inString = false;
	let escaped = false;
	for (let i = 0; i < source.length; i += 1) {
		const ch = source[i]!;
		const next = source[i + 1];
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < source.length && source[i] !== "\n") i += 1;
			if (i < source.length) out += "\n";
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
			i += 1;
			continue;
		}
		out += ch;
	}
	return out;
}

test("signs RS256 App JWTs with Web Crypto for both PKCS#1 and PKCS#8 keys and caches until 60s before expiry", async () => {
	for (const format of ["pkcs1", "pkcs8"] as const) {
		const { publicKey, privateKey } = generateRsaKeyPair(format);
		let nowMs = 1_700_000_000_000;
		const signJwt = createAppJwtSigner({
			appId: 4242,
			privateKey,
			now: () => nowMs,
		});

		const token1 = await signJwt();
		const { header, payload } = verifyRs256Jwt(token1, publicKey);
		assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
		assert.equal(payload["iss"], "4242");
		assert.equal(payload["iat"], 1_700_000_000 - 60);
		assert.equal(payload["exp"], 1_700_000_000 + 9 * 60);

		// 7m59s later (61s before exp): cached JWT is reused.
		nowMs += (8 * 60 - 1) * 1000;
		assert.equal(await signJwt(), token1);

		// 8m00s later (60s before exp): fresh JWT is signed.
		nowMs += 1000;
		const token2 = await signJwt();
		assert.notEqual(token2, token1);
		const verified2 = verifyRs256Jwt(token2, publicKey);
		assert.equal(verified2.payload["iat"], Math.floor(nowMs / 1000) - 60);
		assert.equal(verified2.payload["exp"], Math.floor(nowMs / 1000) + 9 * 60);
	}
});

test("createGitHubClients imports keys lazily so placeholder PEM strings do not throw at construction", async () => {
	const clients = createGitHubClients(
		{
			appId: 123,
			privateKey: "-----BEGIN PRIVATE KEY-----\nnot-real-der\n-----END PRIVATE KEY-----",
		},
		undefined,
		{
			fetch: async () => Response.json({}),
		},
	);
	assert.ok(clients.app);
	assert.ok(clients.installation(1));

	await assert.rejects(() => clients.app.request("GET /app"));
});

test("exchanges installation access tokens with App JWT and caches until 5 minutes before expires_at", async () => {
	const { publicKey, privateKey } = generateRsaKeyPair("pkcs1");
	let nowMs = 1_700_000_000_000;
	let tokenExchanges = 0;
	const seenAuthHeaders: { path: string; auth: string | null }[] = [];

	const clients = createGitHubClients(
		{ appId: 777, privateKey },
		undefined,
		{
			now: () => nowMs,
			fetch: async (input, init) => {
				const url = new URL(String(input));
				const headers = new Headers(init?.headers);
				seenAuthHeaders.push({ path: url.pathname, auth: headers.get("authorization") });

				if (url.pathname === "/app/installations/99/access_tokens" && init?.method === "POST") {
					tokenExchanges += 1;
					const auth = headers.get("authorization") ?? "";
					assert.ok(auth.startsWith("Bearer "));
					verifyRs256Jwt(auth.slice("Bearer ".length), publicKey);
					return Response.json({
						token: `ghs_token_${tokenExchanges}`,
						expires_at: new Date(nowMs + 60 * 60 * 1000).toISOString(),
					});
				}
				if (url.pathname === "/repos/acme/app") {
					return Response.json({
						full_name: "acme/app",
						default_branch: "main",
						archived: false,
					});
				}
				return new Response("Not Found", { status: 404 });
			},
		},
	);

	const inst = clients.installation(99);
	const first = await inst.repos.get({ owner: "acme", repo: "app" });
	assert.equal(first.data.full_name, "acme/app");
	assert.equal(tokenExchanges, 1);

	// 54m59s later (5m01s before expires_at): cached installation token is reused.
	nowMs += (55 * 60 - 1) * 1000;
	await inst.repos.get({ owner: "acme", repo: "app" });
	assert.equal(tokenExchanges, 1);
	assert.equal(seenAuthHeaders.at(-1)?.auth, "Bearer ghs_token_1");

	// 55m00s later (5m00s before expires_at): installation token is refreshed.
	nowMs += 1000;
	await inst.repos.get({ owner: "acme", repo: "app" });
	assert.equal(tokenExchanges, 2);
	assert.equal(seenAuthHeaders.at(-1)?.auth, "Bearer ghs_token_2");
});

test("handles REST path encoding, query params, JSON bodies, plain-text diffs, and 204 responses", async () => {
	const requests: {
		method: string;
		url: string;
		headers: Record<string, string>;
		body: string | null;
	}[] = [];

	const client = createGitHubClient({
		getToken: async () => "test-token",
		fetch: async (input, init) => {
			const headersObj: Record<string, string> = {};
			new Headers(init?.headers).forEach((value, key) => {
				headersObj[key] = value;
			});
			requests.push({
				method: init?.method ?? "GET",
				url: String(input),
				headers: headersObj,
				body: typeof init?.body === "string" ? init.body : null,
			});

			const url = new URL(String(input));
			if (url.pathname === "/repos/acme/app/pulls/12" && headersObj["accept"] === "application/vnd.github.diff") {
				return new Response("diff --git a/a.ts b/a.ts\n+hello\n", {
					status: 200,
					headers: { "content-type": "application/vnd.github.v3.diff; charset=utf-8" },
				});
			}
			if (url.pathname === "/repos/acme/app/issues/12/reactions/55" && init?.method === "DELETE") {
				return new Response(null, { status: 204 });
			}
			if (url.pathname === "/repos/acme/app/contents/.github/nested/.pig.yml") {
				return Response.json({
					type: "file",
					content: Buffer.from("model: test\n").toString("base64"),
				});
			}
			if (url.pathname === "/users/yangs-pig%5Bbot%5D") {
				return Response.json({ id: 1001, login: "yangs-pig[bot]" });
			}
			if (url.pathname === "/repos/acme/app/issues/12/comments" && init?.method === "POST") {
				return Response.json({ id: 88, body: "hi" }, { status: 201 });
			}
			return Response.json({ ok: true });
		},
	});

	// 1. Plain-text diff response via .request()
	const diffRes = await client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
		owner: "acme",
		repo: "app",
		pull_number: 12,
		headers: { accept: "application/vnd.github.diff" },
	});
	assert.equal(diffRes.status, 200);
	assert.equal(diffRes.data, "diff --git a/a.ts b/a.ts\n+hello\n");
	assert.equal(requests[0]?.headers["authorization"], "Bearer test-token");
	assert.equal(requests[0]?.headers["x-github-api-version"], "2022-11-28");
	assert.equal(requests[0]?.headers["user-agent"], "pig-github-app");
	assert.equal(requests[0]?.headers["accept"], "application/vnd.github.diff");

	// 2. 204 No Content response via reactions.deleteForIssue
	const delRes = await client.reactions.deleteForIssue({
		owner: "acme",
		repo: "app",
		issue_number: 12,
		reaction_id: 55,
	});
	assert.equal(delRes.status, 204);
	assert.equal(delRes.data, undefined);
	assert.equal(requests[1]?.method, "DELETE");
	assert.equal(requests[1]?.body, null);

	// 3. Nested path + query param in repos.getContent
	const contentRes = await client.repos.getContent({
		owner: "acme",
		repo: "app",
		path: ".github/nested/.pig.yml",
		ref: "main",
	});
	assert.equal(contentRes.status, 200);
	assert.equal(
		requests[2]?.url,
		"https://api.github.com/repos/acme/app/contents/.github/nested/.pig.yml?ref=main",
	);

	// 4. Special characters encoded in users.getByUsername
	const userRes = await client.users.getByUsername({ username: "yangs-pig[bot]" });
	assert.equal(userRes.data.id, 1001);
	assert.equal(requests[3]?.url, "https://api.github.com/users/yangs-pig%5Bbot%5D");

	// 5. JSON body on POST issues.createComment
	const commentRes = await client.issues.createComment({
		owner: "acme",
		repo: "app",
		issue_number: 12,
		body: "hello world",
	});
	assert.equal(commentRes.status, 201);
	assert.equal(commentRes.data.id, 88);
	assert.equal(requests[4]?.headers["content-type"], "application/json");
	assert.deepEqual(JSON.parse(requests[4]?.body ?? "{}"), { body: "hello world" });
});

test("paginates array and repositories-keyed responses using Link rel=next headers and blocks cross-origin links", async () => {
	const client = createGitHubClient({
		getToken: async () => "page-token",
		fetch: async (input) => {
			const url = new URL(String(input));
			const page = url.searchParams.get("page") ?? "1";

			if (url.pathname === "/app/installations") {
				if (page === "1") {
					return Response.json([{ id: 1 }, { id: 2 }], {
						headers: {
							link: '<https://api.github.com/app/installations?per_page=100&page=2>; rel="next", <https://api.github.com/app/installations?per_page=100&page=2>; rel="last"',
						},
					});
				}
				return Response.json([{ id: 3 }], {
					headers: {
						link: '<https://api.github.com/app/installations?per_page=100&page=1>; rel="prev"',
					},
				});
			}

			if (url.pathname === "/installation/repositories") {
				if (page === "1") {
					return Response.json(
						{
							total_count: 3,
							repositories: [
								{ full_name: "acme/one", default_branch: "main", archived: false },
								{ full_name: "acme/two", default_branch: "main", archived: false },
							],
						},
						{
							headers: {
								link: '<https://api.github.com/installation/repositories?per_page=100&page=2>; rel="next"',
							},
						},
					);
				}
				return Response.json({
					total_count: 3,
					repositories: [
						{ full_name: "acme/three", default_branch: "main", archived: true },
					],
				});
			}

			return new Response("Not Found", { status: 404 });
		},
	});

	const installations = await client.paginate(client.apps.listInstallations, {
		per_page: 100,
	});
	assert.deepEqual(
		installations.map((entry) => entry.id),
		[1, 2, 3],
	);

	const repos = await client.paginate(client.apps.listReposAccessibleToInstallation, {
		per_page: 100,
	});
	assert.deepEqual(
		repos.map((repo) => repo.full_name),
		["acme/one", "acme/two", "acme/three"],
	);

	// Cross-origin Link rel="next" must be rejected so Bearer tokens cannot leak.
	const maliciousClient = createGitHubClient({
		getToken: async () => "secret-token",
		fetch: async () =>
			Response.json([{ id: 1 }], {
				headers: {
					link: '<https://evil.example.com/steal?page=2>; rel="next"',
				},
			}),
	});
	await assert.rejects(
		() => maliciousClient.paginate(maliciousClient.apps.listInstallations),
		/cross-origin/i,
	);
});

test("paginate resolves relative Link targets, stops on repeated/cyclic links, and enforces MAX_PAGINATION_PAGES", async () => {
	// 1. Relative Link target resolved against baseUrl
	const relativeRequests: string[] = [];
	const relativeClient = createGitHubClient({
		getToken: async () => "rel-token",
		fetch: async (input) => {
			const url = String(input);
			relativeRequests.push(url);
			const parsed = new URL(url);
			if (parsed.searchParams.get("page") === "2") {
				return Response.json([{ id: 2 }]);
			}
			return Response.json([{ id: 1 }], {
				headers: {
					link: '</app/installations?page=2>; rel="next"',
				},
			});
		},
	});
	const relativeItems = await relativeClient.paginate(relativeClient.apps.listInstallations);
	assert.deepEqual(
		relativeItems.map((item) => item.id),
		[1, 2],
	);
	assert.deepEqual(relativeRequests, [
		"https://api.github.com/app/installations",
		"https://api.github.com/app/installations?page=2",
	]);

	// 2. Protocol-relative cross-origin Link target is still blocked
	const protoRelClient = createGitHubClient({
		getToken: async () => "secret-token",
		fetch: async () =>
			Response.json([{ id: 1 }], {
				headers: {
					link: '<//evil.example.com/steal?page=2>; rel="next"',
				},
			}),
	});
	await assert.rejects(
		() => protoRelClient.paginate(protoRelClient.apps.listInstallations),
		/cross-origin/i,
	);

	// 3. Repeated / cyclic rel="next" terminates without looping or duplicating pages
	let cycleFetches = 0;
	const cyclicClient = createGitHubClient({
		getToken: async () => "cycle-token",
		fetch: async (input) => {
			cycleFetches += 1;
			const parsed = new URL(String(input));
			const page = parsed.searchParams.get("page") ?? "1";
			if (page === "1") {
				return Response.json([{ id: 1 }], {
					headers: {
						link: '<https://api.github.com/app/installations?page=2>; rel="next"',
					},
				});
			}
			// Points back to page 1 (initial URL) creating a cycle.
			return Response.json([{ id: 2 }], {
				headers: {
					link: '<https://api.github.com/app/installations>; rel="next"',
				},
			});
		},
	});
	const cyclicItems = await cyclicClient.paginate(cyclicClient.apps.listInstallations);
	assert.deepEqual(
		cyclicItems.map((item) => item.id),
		[1, 2],
	);
	assert.equal(cycleFetches, 2);

	// 4. Unbounded unique rel="next" links stop at MAX_PAGINATION_PAGES
	let capFetches = 0;
	const cappedClient = createGitHubClient({
		getToken: async () => "cap-token",
		fetch: async () => {
			capFetches += 1;
			return Response.json([{ id: capFetches }], {
				headers: {
					link: `<https://api.github.com/app/installations?page=${capFetches + 1}>; rel="next"`,
				},
			});
		},
	});
	const cappedItems = await cappedClient.paginate(cappedClient.apps.listInstallations);
	assert.equal(capFetches, MAX_PAGINATION_PAGES);
	assert.equal(cappedItems.length, MAX_PAGINATION_PAGES);
});

test("paginate fetches numeric pages 2..N in parallel with bounded concurrency, exact order, query-param preservation, and MAX_PAGINATION_PAGES cap", async () => {
	// 1. Bounded concurrency + out-of-order completion still preserves ascending page order.
	let inFlight = 0;
	let maxInFlight = 0;
	const seenUrls: string[] = [];
	const totalPages = 10;
	const client = createGitHubClient({
		baseUrl: "https://proxy.example/api/v3/",
		getToken: async () => "parallel-token",
		fetch: async (input) => {
			const url = String(input);
			seenUrls.push(url);
			const parsed = new URL(url);
			const page = Number(parsed.searchParams.get("page") ?? "1");
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			// Reverse delay so later pages resolve before earlier pages.
			const delayMs = page === 1 ? 0 : (totalPages - page + 1) * 5;
			await new Promise((resolve) => setTimeout(resolve, delayMs));
			inFlight -= 1;

			if (page === 1) {
				return Response.json(
					{
						total_count: totalPages,
						repositories: [
							{ full_name: "acme/repo-01", default_branch: "main", archived: false },
						],
					},
					{
						headers: {
							link: `<installation/repositories?per_page=100&state=open&page=2>; rel="next", <installation/repositories?per_page=100&state=open&page=${totalPages}>; rel="last"`,
						},
					},
				);
			}
			return Response.json({
				total_count: totalPages,
				repositories: [
					{
						full_name: `acme/repo-${String(page).padStart(2, "0")}`,
						default_branch: "main",
						archived: false,
					},
				],
			});
		},
	});

	const repos = await client.paginate(
		client.apps.listReposAccessibleToInstallation,
		{ per_page: 100 },
		{ concurrency: 4 },
	);
	assert.equal(maxInFlight, 4);
	assert.equal(seenUrls.length, totalPages);
	assert.deepEqual(
		repos.map((repo) => repo.full_name),
		Array.from({ length: totalPages }, (_, index) => `acme/repo-${String(index + 1).padStart(2, "0")}`),
	);
	// Every generated page 2..N URL preserves baseUrl path prefix and extra query params from rel="next".
	for (let page = 2; page <= totalPages; page += 1) {
		assert.ok(
			seenUrls.includes(
				`https://proxy.example/api/v3/installation/repositories?per_page=100&state=open&page=${page}`,
			),
			`Expected generated URL for page ${page}`,
		);
	}

	// 2. rel="last" beyond MAX_PAGINATION_PAGES is capped at MAX_PAGINATION_PAGES total pages.
	const cappedPages: number[] = [];
	const cappedClient = createGitHubClient({
		getToken: async () => "cap-token",
		fetch: async (input) => {
			const page = Number(new URL(String(input)).searchParams.get("page") ?? "1");
			cappedPages.push(page);
			if (page === 1) {
				return Response.json([{ id: 1 }], {
					headers: {
						link: `<https://api.github.com/app/installations?per_page=100&page=2>; rel="next", <https://api.github.com/app/installations?per_page=100&page=${MAX_PAGINATION_PAGES + 50}>; rel="last"`,
					},
				});
			}
			return Response.json([{ id: page }]);
		},
	});
	const cappedItems = await cappedClient.paginate(
		cappedClient.apps.listInstallations,
		{ per_page: 100 },
		{ concurrency: 5 },
	);
	assert.equal(cappedPages.length, MAX_PAGINATION_PAGES);
	assert.deepEqual(
		cappedItems.map((item) => item.id),
		Array.from({ length: MAX_PAGINATION_PAGES }, (_, index) => index + 1),
	);
});

test("paginate enforces same-origin on rel=last, falls back sequentially on missing/non-numeric/inconsistent rel=last, and rejects cleanly on errors", async () => {
	// 1. Cross-origin rel="last" (both absolute and protocol-relative) is rejected before any page 2 request runs.
	for (const badLast of [
		"https://evil.example.com/app/installations?page=5",
		"//evil.example.com/app/installations?page=5",
	]) {
		let calls = 0;
		const client = createGitHubClient({
			getToken: async () => "secret-token",
			fetch: async () => {
				calls += 1;
				return Response.json([{ id: 1 }], {
					headers: {
						link: `<https://api.github.com/app/installations?page=2>; rel="next", <${badLast}>; rel="last"`,
					},
				});
			},
		});
		await assert.rejects(
			() => client.paginate(client.apps.listInstallations),
			/cross-origin/i,
		);
		assert.equal(calls, 1);
	}

	// 2. Non-numeric, cursor-based, or inconsistent rel="last" falls back to sequential rel="next" traversal.
	const fallbackCases = [
		'<https://api.github.com/app/installations?page=2>; rel="next", <https://api.github.com/app/installations?page=abc>; rel="last"',
		'<https://api.github.com/app/installations?cursor=c2>; rel="next", <https://api.github.com/app/installations?cursor=c3>; rel="last"',
		'<https://api.github.com/app/installations?page=2>; rel="next", <https://api.github.com/app/installations?page=1>; rel="last"',
		'<https://api.github.com/app/installations?page=2>; rel="next", <https://api.github.com/other/path?page=3>; rel="last"',
		'<https://api.github.com/app/installations?per_page=100&page=2>; rel="next", <https://api.github.com/app/installations?per_page=50&page=3>; rel="last"',
	];
	for (const page1Link of fallbackCases) {
		let inFlight = 0;
		let maxInFlight = 0;
		let step = 0;
		const client = createGitHubClient({
			getToken: async () => "seq-token",
			fetch: async () => {
				step += 1;
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 5));
				inFlight -= 1;
				if (step === 1) {
					return Response.json([{ id: 1 }], { headers: { link: page1Link } });
				}
				if (step === 2) {
					return Response.json([{ id: 2 }], {
						headers: {
							link: '<https://api.github.com/app/installations?page=3>; rel="next"',
						},
					});
				}
				return Response.json([{ id: 3 }]);
			},
		});
		const items = await client.paginate(client.apps.listInstallations, undefined, {
			concurrency: 5,
		});
		assert.equal(maxInFlight, 1);
		assert.deepEqual(
			items.map((item) => item.id),
			[1, 2, 3],
		);
	}

	// 3. Mid-pagination failure rejects cleanly without launching remaining unstarted pages.
	const requestedPages: number[] = [];
	const failingClient = createGitHubClient({
		getToken: async () => "err-token",
		fetch: async (input) => {
			const page = Number(new URL(String(input)).searchParams.get("page") ?? "1");
			requestedPages.push(page);
			if (page === 1) {
				return Response.json([{ id: 1 }], {
					headers: {
						link: '<https://api.github.com/app/installations?page=2>; rel="next", <https://api.github.com/app/installations?page=10>; rel="last"',
					},
				});
			}
			if (page === 3) {
				return Response.json({ message: "boom on page 3" }, { status: 500 });
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
			return Response.json([{ id: page }]);
		},
	});
	await assert.rejects(
		() => failingClient.paginate(failingClient.apps.listInstallations, undefined, { concurrency: 2 }),
		(error: unknown) => error instanceof GitHubRequestError && error.status === 500 && /boom on page 3/.test(error.message),
	);
	assert.ok(
		requestedPages.length < 10,
		`Expected unstarted pages to be skipped after failure, got ${requestedPages.length} requests`,
	);
	// 4. Single-page response with no rel="next" ignores stray/off-origin rel="last" without failing.
	let singlePageCalls = 0;
	const singlePageClient = createGitHubClient({
		getToken: async () => "single-page-token",
		fetch: async () => {
			singlePageCalls += 1;
			return Response.json([{ id: 42 }], {
				headers: {
					link: '<https://evil.example.com/app/installations?page=5>; rel="last"',
				},
			});
		},
	});
	const singlePageItems = await singlePageClient.paginate(
		singlePageClient.apps.listInstallations,
	);
	assert.equal(singlePageCalls, 1);
	assert.deepEqual(
		singlePageItems.map((item) => item.id),
		[42],
	);

	// 5. Custom ConcurrencyLimiter with maxConcurrency <= 0 or NaN is normalized to >= 1 and fetches all pages.
	for (const badMaxConcurrency of [0, Number.NaN]) {
		let limiterRuns = 0;
		const customLimiter = {
			maxConcurrency: badMaxConcurrency,
			run<T>(fn: () => Promise<T>): Promise<T> {
				limiterRuns += 1;
				return fn();
			},
		};
		const customLimiterClient = createGitHubClient({
			getToken: async () => "custom-limiter-token",
			fetch: async (input) => {
				const page = Number(new URL(String(input)).searchParams.get("page") ?? "1");
				if (page === 1) {
					return Response.json([{ id: 1 }], {
						headers: {
							link: '<https://api.github.com/app/installations?page=2>; rel="next", <https://api.github.com/app/installations?page=4>; rel="last"',
						},
					});
				}
				return Response.json([{ id: page }]);
			},
		});
		const items = await customLimiterClient.paginate(
			customLimiterClient.apps.listInstallations,
			undefined,
			{ limiter: customLimiter },
		);
		assert.equal(limiterRuns, 4);
		assert.deepEqual(
			items.map((item) => item.id),
			[1, 2, 3, 4],
		);
	}
});

test("rejects dot-segment traversal in route parameters and preserves baseUrl path prefixes", async () => {
	const requests: string[] = [];
	const client = createGitHubClient({
		baseUrl: "https://proxy.example/api/v3/",
		getToken: async () => "prefix-token",
		fetch: async (input) => {
			requests.push(String(input));
			return Response.json({
				full_name: "acme/app",
				default_branch: "main",
				archived: false,
			});
		},
	});

	// 1. baseUrl path prefix (/api/v3) is preserved on REST calls
	const repo = await client.repos.get({ owner: "acme", repo: "app" });
	assert.equal(repo.data.full_name, "acme/app");
	assert.equal(requests[0], "https://proxy.example/api/v3/repos/acme/app");

	// 2. Dot-segments in {path} cannot escape /contents/
	for (const badPath of ["../../user", "./.pig.yml", "src/../secrets"]) {
		await assert.rejects(
			() =>
				client.repos.getContent({
					owner: "acme",
					repo: "app",
					path: badPath,
				}),
			/dot-segments/i,
		);
	}
	assert.equal(requests.length, 1, "rejected dot-segment calls must not issue HTTP requests");

	// 3. Legitimate dotfiles like .pig.yml and .github/nested/.pig.yml still work under prefixed baseUrl
	await client.repos.getContent({
		owner: "acme",
		repo: "app",
		path: ".github/nested/.pig.yml",
		ref: "main",
	});
	assert.equal(
		requests[1],
		"https://proxy.example/api/v3/repos/acme/app/contents/.github/nested/.pig.yml?ref=main",
	);
});

test("throws structured GitHubRequestError, routes non-2xx logs to logger.debug, and classifies rate limits", async () => {
	const logCalls: { level: string; message: string }[] = [];
	const logger: Logger = {
		debug: (message) => {
			logCalls.push({ level: "debug", message });
		},
		info: (message) => {
			logCalls.push({ level: "info", message });
		},
		warn: (message) => {
			logCalls.push({ level: "warn", message });
		},
		error: (message) => {
			logCalls.push({ level: "error", message });
		},
		child: () => logger,
	};

	let nextStatus = 403;
	let nextHeaders: Record<string, string> = {};
	let nextBody: unknown = { message: "API rate limit exceeded" };

	const client = createGitHubClient({
		getToken: async () => "err-token",
		logger,
		fetch: async () =>
			new Response(typeof nextBody === "string" ? nextBody : JSON.stringify(nextBody), {
				status: nextStatus,
				headers: {
					"content-type": typeof nextBody === "string" ? "text/plain" : "application/json",
					...nextHeaders,
				},
			}),
	});

	// 1. 403 with x-ratelimit-remaining: 0 -> retryable
	nextStatus = 403;
	nextHeaders = { "X-RateLimit-Remaining": "0" };
	nextBody = { message: "API rate limit exceeded" };
	await assert.rejects(
		() => client.repos.get({ owner: "acme", repo: "app" }),
		(error: unknown) => {
			assert.ok(error instanceof GitHubRequestError);
			assert.equal(error.status, 403);
			assert.equal(error.message, "API rate limit exceeded");
			assert.equal(error.response.headers["x-ratelimit-remaining"], "0");
			assert.deepEqual(classifyGitHubError(error), {
				status: 403,
				retryable: true,
				message: "API rate limit exceeded",
			});
			return true;
		},
	);

	// 2. 403 with Retry-After -> retryable
	nextStatus = 403;
	nextHeaders = { "Retry-After": "60" };
	nextBody = { message: "Secondary rate limit" };
	await assert.rejects(
		() => client.repos.get({ owner: "acme", repo: "app" }),
		(error: unknown) => {
			assert.ok(error instanceof GitHubRequestError);
			assert.equal(error.response.headers["retry-after"], "60");
			assert.equal(classifyGitHubError(error).retryable, true);
			return true;
		},
	);

	// 3. 429 -> retryable
	nextStatus = 429;
	nextHeaders = { "Retry-After": "30" };
	nextBody = { message: "Too Many Requests" };
	await assert.rejects(
		() => client.repos.get({ owner: "acme", repo: "app" }),
		(error: unknown) => {
			assert.equal(classifyGitHubError(error).retryable, true);
			assert.equal(classifyGitHubError(error).status, 429);
			return true;
		},
	);

	// 4. 404 -> non-retryable, numeric status === 404
	nextStatus = 404;
	nextHeaders = {};
	nextBody = { message: "Not Found" };
	await assert.rejects(
		() => client.repos.getContent({ owner: "acme", repo: "app", path: ".pig.yml" }),
		(error: unknown) => {
			assert.ok(error instanceof GitHubRequestError);
			assert.equal(error.status, 404);
			assert.deepEqual(classifyGitHubError(error), {
				status: 404,
				retryable: false,
				message: "Not Found",
			});
			return true;
		},
	);

	// 5. 502 plain text -> retryable
	nextStatus = 502;
	nextHeaders = {};
	nextBody = "Bad Gateway";
	await assert.rejects(
		() => client.repos.get({ owner: "acme", repo: "app" }),
		(error: unknown) => {
			assert.deepEqual(classifyGitHubError(error), {
				status: 502,
				retryable: true,
				message: "Bad Gateway",
			});
			return true;
		},
	);

	// All non-2xx diagnostics were routed exclusively to logger.debug.
	assert.equal(logCalls.length, 5);
	assert.ok(logCalls.every((entry) => entry.level === "debug"));
});

test("worker esbuild bundle contains zero @octokit/* modules and package.json has no Octokit dependencies", async () => {
	const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	for (const depName of [
		...Object.keys(pkg.dependencies ?? {}),
		...Object.keys(pkg.devDependencies ?? {}),
	]) {
		assert.ok(
			!depName.startsWith("@octokit/"),
			`Unexpected @octokit dependency in package.json: ${depName}`,
		);
	}

	const wranglerConfig = JSON.parse(
		stripJsoncComments(readFileSync(resolve(REPO_ROOT, "wrangler.jsonc"), "utf8")),
	) as { alias?: Record<string, string> };
	const resolvedAlias = Object.fromEntries(
		Object.entries(wranglerConfig.alias ?? {}).map(([key, target]) => [
			key,
			resolve(REPO_ROOT, target),
		]),
	);
	const outDir = mkdtempSync(join(tmpdir(), "pig-octokit-bundle-check-"));

	try {
		const result = await esbuild({
			entryPoints: [resolve(REPO_ROOT, "src/cloudflare/worker.ts")],
			bundle: true,
			metafile: true,
			format: "esm",
			platform: "neutral",
			mainFields: ["module", "main"],
			external: ["cloudflare:*", "node:*"],
			alias: resolvedAlias,
			outfile: join(outDir, "worker.js"),
		});
		const inputKeys = Object.keys(result.metafile.inputs);
		const octokitModules = inputKeys.filter((key) => /(^|\/)node_modules\/@octokit\//.test(key));
		assert.deepEqual(
			octokitModules,
			[],
			`Expected zero @octokit/* modules in Worker bundle, found: ${octokitModules.join(", ")}`,
		);
		assert.ok(
			inputKeys.some((key) => key.endsWith("src/github/auth.ts")),
			"Expected src/github/auth.ts in Worker bundle metafile",
		);
		assert.ok(
			inputKeys.some((key) => key.endsWith("src/github/client.ts")),
			"Expected src/github/client.ts in Worker bundle metafile",
		);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

test("runWithConcurrency bounds concurrency, preserves order, and supports fail-fast and onError modes", async () => {
	// 1. Fail-fast mode preserves order and bounds in-flight workers.
	let inFlight = 0;
	let maxInFlight = 0;
	const gates = Array.from({ length: 5 }, () => {
		let release!: () => void;
		const ready = new Promise<void>((resolve) => {
			release = resolve;
		});
		return { ready, release };
	});
	const orderedPromise = runWithConcurrency(
		[10, 20, 30, 40, 50],
		async (value, index) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await gates[index]!.ready;
			inFlight -= 1;
			return value * 2;
		},
		{ concurrency: 2 },
	);
	// Release out of order so later items complete before earlier ones.
	gates[1]!.release();
	gates[0]!.release();
	gates[3]!.release();
	gates[2]!.release();
	gates[4]!.release();
	assert.deepEqual(await orderedPromise, [20, 40, 60, 80, 100]);
	assert.equal(maxInFlight, 2);

	// 2. Fail-fast mode stops launching remaining items after the first error.
	const started: number[] = [];
	await assert.rejects(
		() =>
			runWithConcurrency(
				[0, 1, 2, 3, 4],
				async (item) => {
					started.push(item);
					if (item === 0) {
						throw new Error("stop here");
					}
					return item;
				},
				{ concurrency: 1 },
			),
		/stop here/,
	);
	assert.deepEqual(started, [0]);

	// 3. Per-item onError mode records errors and processes all remaining items.
	const errors: { item: number; index: number; message: string }[] = [];
	const partial = await runWithConcurrency(
		[1, 2, 3, 4],
		async (item) => {
			if (item % 2 === 0) {
				throw new Error(`bad-${item}`);
			}
			return item * 10;
		},
		{
			concurrency: 2,
			onError: (error, item, index) => {
				errors.push({
					item,
					index,
					message: error instanceof Error ? error.message : String(error),
				});
			},
		},
	);
	assert.deepEqual(partial, [10, undefined, 30, undefined]);
	assert.deepEqual(
		errors.sort((a, b) => a.index - b.index),
		[
			{ item: 2, index: 1, message: "bad-2" },
			{ item: 4, index: 3, message: "bad-4" },
		],
	);
});

test("InstallationIdCache caches positive IDs by canonical repoKey with TTL and bounded LRU eviction", () => {
	let nowMs = 1_000;
	const cache = new InstallationIdCache({
		ttlMs: 10_000,
		maxEntries: 2,
		now: () => nowMs,
	});

	// Non-positive or non-integer IDs are ignored.
	cache.set("acme/bad", 0);
	cache.set("acme/bad", -5);
	cache.set("acme/bad", 1.5);
	assert.equal(cache.size, 0);

	// Canonical repoKey folding.
	cache.set("Acme/One", 11);
	cache.set("acme/two", 22);
	assert.equal(cache.size, 2);
	assert.equal(cache.get("ACME/ONE"), 11); // Touches acme/one so acme/two is LRU.

	// Adding a third entry evicts acme/two while keeping acme/one.
	cache.set("acme/three", 33);
	assert.equal(cache.size, 2);
	assert.equal(cache.get("acme/two"), null);
	assert.equal(cache.get("acme/one"), 11);
	assert.equal(cache.get("acme/three"), 33);

	// Entries expire at TTL boundary.
	nowMs += 9_999;
	assert.equal(cache.get("acme/one"), 11);
	nowMs += 1;
	assert.equal(cache.get("acme/one"), null);
	assert.equal(cache.get("acme/three"), null);
	assert.equal(cache.size, 0);
});

test("createGitHubClients caches installation IDs with TTL, never caches 404s, and evicts on 401, 404, and pruneInstallations", async () => {
	const { privateKey } = generateRsaKeyPair("pkcs1");
	let nowMs = 1_700_000_000_000;
	let installationLookups = 0;
	let currentInstallationId: number | null = null;
	let tokenExchangeStatus = 200;
	let repoGetStatus = 200;

	const clients = createGitHubClients(
		{ appId: 888, privateKey },
		undefined,
		{
			now: () => nowMs,
			installationIdTtlMs: 60_000,
			maxCachedInstallationIds: 2,
			fetch: async (input, init) => {
				const url = new URL(String(input));
				if (url.pathname === "/repos/acme/app/installation") {
					installationLookups += 1;
					if (currentInstallationId === null) {
						return Response.json({ message: "Not Found" }, { status: 404 });
					}
					return Response.json({ id: currentInstallationId });
				}
				if (url.pathname === "/repos/acme/other/installation") {
					installationLookups += 1;
					return Response.json({ id: 202 });
				}
				if (url.pathname.endsWith("/access_tokens") && init?.method === "POST") {
					if (tokenExchangeStatus !== 200) {
						return Response.json({ message: "error" }, { status: tokenExchangeStatus });
					}
					return Response.json({
						token: "ghs_test",
						expires_at: new Date(nowMs + 60 * 60 * 1000).toISOString(),
					});
				}
				if (url.pathname === "/repos/acme/app") {
					if (repoGetStatus !== 200) {
						return Response.json({ message: "error" }, { status: repoGetStatus });
					}
					return Response.json({
						full_name: "acme/app",
						default_branch: "main",
						archived: false,
					});
				}
				if (url.pathname === "/repos/acme/app/contents/.pig.yml") {
					return Response.json({ message: "Not Found" }, { status: 404 });
				}
				return Response.json({ message: "Not Found" }, { status: 404 });
			},
		},
	);

	// 1. HTTP 404 is not cached so installing the app works immediately on the next lookup.
	assert.equal(await clients.resolveInstallationId?.("acme/app"), null);
	assert.equal(installationLookups, 1);
	currentInstallationId = 101;
	assert.equal(await clients.resolveInstallationId?.("Acme/App"), 101);
	assert.equal(installationLookups, 2);

	// 2. Subsequent lookups within TTL reuse the cached value without hitting GitHub.
	nowMs += 30_000;
	assert.equal(await clients.resolveInstallationId?.("acme/app"), 101);
	assert.equal(installationLookups, 2);

	// 3. Routine sub-resource 404s (.pig.yml, collaborator permission, deleted comment, missing issue,
	//    and absolute pagination URLs) do not evict the cached installation ID.
	const inst = clients.installation(101);
	await assert.rejects(
		() => inst.repos.getContent({ owner: "acme", repo: "app", path: ".pig.yml" }),
		(error: unknown) => error instanceof GitHubRequestError && error.status === 404,
	);
	await assert.rejects(
		() =>
			inst.repos.getCollaboratorPermissionLevel({
				owner: "acme",
				repo: "app",
				username: "stranger",
			}),
		(error: unknown) => error instanceof GitHubRequestError && error.status === 404,
	);
	await assert.rejects(
		() =>
			inst.issues.updateComment({
				owner: "acme",
				repo: "app",
				comment_id: 999,
				body: "progress",
			}),
		(error: unknown) => error instanceof GitHubRequestError && error.status === 404,
	);
	await assert.rejects(
		() => inst.issues.get({ owner: "acme", repo: "app", issue_number: 404 }),
		(error: unknown) => error instanceof GitHubRequestError && error.status === 404,
	);
	await assert.rejects(
		() => inst.request("GET https://api.github.com/repos/acme/app/issues?page=2"),
		(error: unknown) => error instanceof GitHubRequestError && error.status === 404,
	);
	assert.equal(await clients.resolveInstallationId?.("acme/app"), 101);
	assert.equal(installationLookups, 2);

	// 4. Repository-level 404 (both relative route and absolute URL) evicts the stale repoKey(repo) entry.
	repoGetStatus = 404;
	await assert.rejects(
		() => inst.repos.get({ owner: "acme", repo: "app" }),
		(error: unknown) => error instanceof GitHubRequestError && error.status === 404,
	);
	repoGetStatus = 200;
	currentInstallationId = 105;
	assert.equal(await clients.resolveInstallationId?.("acme/app"), 105);
	assert.equal(installationLookups, 3);

	repoGetStatus = 404;
	await assert.rejects(
		() => clients.installation(105).request("GET https://api.github.com/repos/acme/app"),
		(error: unknown) => error instanceof GitHubRequestError && error.status === 404,
	);
	repoGetStatus = 200;
	currentInstallationId = 106;
	assert.equal(await clients.resolveInstallationId?.("acme/app"), 106);
	assert.equal(installationLookups, 4);

	// 5. Token exchange 401 evicts cached repo entries for that installation ID.
	tokenExchangeStatus = 401;
	await assert.rejects(
		() => clients.installation(106).repos.get({ owner: "acme", repo: "app" }),
		(error: unknown) => error instanceof GitHubRequestError && error.status === 401,
	);
	tokenExchangeStatus = 200;
	currentInstallationId = 107;
	assert.equal(await clients.resolveInstallationId?.("acme/app"), 107);
	assert.equal(installationLookups, 5);

	// 6. pruneInstallations clears cached repo entries whose installation IDs are no longer active.
	assert.equal(await clients.resolveInstallationId?.("acme/other"), 202);
	assert.equal(installationLookups, 6);
	clients.pruneInstallations?.(new Set([202]));
	assert.equal(await clients.resolveInstallationId?.("acme/other"), 202);
	assert.equal(installationLookups, 6);
	assert.equal(await clients.resolveInstallationId?.("acme/app"), 107);
	assert.equal(installationLookups, 7);

	// 7. TTL expiry triggers a fresh lookup.
	nowMs += 60_000;
	currentInstallationId = 108;
	assert.equal(await clients.resolveInstallationId?.("acme/app"), 108);
	assert.equal(installationLookups, 8);
});
