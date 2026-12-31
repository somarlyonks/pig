import { test } from "node:test";
import assert from "node:assert/strict";
import {
	createGitHubClients,
	DEFAULT_MAX_INSTALLATION_CLIENTS,
	type GitHubClients,
} from "../src/github/app.ts";
import { createGitHubClient } from "../src/github/client.ts";
import { answerRunnerRepos, createRunnerReposHandler } from "../src/cloudflare/runner-repos.ts";
import type { CloudflareEnv } from "../src/cloudflare/env.ts";
import {
	DEFAULT_INSTALLATION_CONCURRENCY,
	resolveServedRepos,
} from "../src/github/served-repos.ts";
import { fetchServedRepos, parseRunnerUrl } from "../src/runner/repos.ts";

function fakeClients(repositoriesByInstallation: Record<number, unknown[]>) {
	const installations = Object.keys(repositoriesByInstallation).map((id) => ({
		id: Number(id),
	}));
	const asked: string[] = [];
	const clients = {
		app: {
			rest: { apps: { listInstallations: "apps.listInstallations" } },
			paginate: async (endpoint: unknown) => {
				asked.push(String(endpoint));
				return installations;
			},
		},
		installation: (id: number) => ({
			rest: { apps: { listReposAccessibleToInstallation: "apps.listRepos" } },
			paginate: async (endpoint: unknown) => {
				asked.push(`${String(endpoint)}#${id}`);
				return repositoriesByInstallation[id] ?? [];
			},
		}),
	};
	return { clients: clients as unknown as Parameters<typeof resolveServedRepos>[0]["clients"], asked };
}

test("an instance with no installations serves nothing, not everything", async () => {
	const { clients, asked } = fakeClients({ 1: [] });
	const answer = await resolveServedRepos({ clients });
	assert.deepEqual(answer, { repos: [], complete: true });
	assert.deepEqual(asked, ["apps.listInstallations", "apps.listRepos#1"]);
});

test("without a claim the runner serves what the App is installed on", async () => {
	const { clients } = fakeClients({
		1: [
			{ full_name: "Acme/App", archived: false },
			{ full_name: "acme/retired", archived: true },
		],
		2: [
			{ full_name: "acme/app", archived: false },
			{ full_name: "Other/Repo", archived: false },
		],
	});
	const answer = await resolveServedRepos({ clients });
	// One entry per repository and folded, so the set is exactly what admission
	// accepts: archived repositories are refused later, with a reason.
	assert.deepEqual(answer.repos, ["acme/app", "acme/retired", "other/repo"]);
	assert.equal(answer.complete, true);
});

test("the runner reads its repository list from the Worker", async () => {
	const seen: string[] = [];
	const repos = await fetchServedRepos({
		pigUrl: "https://pig.example.com/",
		token: "runner-secret",
		fetch: async (input, init) => {
			seen.push(String(input));
			assert.equal((init?.headers as Record<string, string>).authorization, "Bearer runner-secret");
			return Response.json({ repos: ["Acme/App", "acme/app"] });
		},
	});
	assert.deepEqual(repos, { repos: ["acme/app"], complete: true });
	assert.deepEqual(seen, ["https://pig.example.com/api/runner/repos"]);
});

test("a runner refuses a repository list it cannot trust", async () => {
	await assert.rejects(
		fetchServedRepos({
			pigUrl: "https://pig.example.com",
			token: "runner-secret",
			fetch: async () => new Response("nope", { status: 401 }),
		}),
		/GET \/api\/runner\/repos failed: 401/,
	);
	await assert.rejects(
		fetchServedRepos({
			pigUrl: "https://pig.example.com",
			token: "runner-secret",
			fetch: async () => Response.json({}),
		}),
		/returned no repository list/,
	);
	await assert.rejects(
		fetchServedRepos({
			pigUrl: "https://pig.example.com",
			token: "runner-secret",
			fetch: async () => Response.json({ repos: ["acme/app", "../.."] }),
		}),
		/returned an invalid repository/,
	);
});

function clientsFor(repositories: Record<number, unknown[]>): GitHubClients {
	const installations = Object.keys(repositories).map((id) => ({ id: Number(id) }));
	return {
		app: {
			rest: { apps: { listInstallations: "apps.listInstallations" } },
			paginate: async () => installations,
		},
		installation: (id: number) => ({
			rest: { apps: { listReposAccessibleToInstallation: "apps.listRepos" } },
			paginate: async () => repositories[id] ?? [],
		}),
	} as unknown as GitHubClients;
}

function reposRequest(authorization: string | null, method = "GET"): Request {
	return new Request("https://pig.example.com/api/runner/repos", {
		method,
		...(authorization ? { headers: { authorization } } : {}),
	});
}

test("the served-repository endpoint authenticates and answers", async () => {
	const enumerateFor = (repositories: Record<number, unknown[]>) => () =>
		resolveServedRepos({ clients: clientsFor(repositories) }).then((answer) => ({
			repos: answer.repos,
			complete: answer.complete,
		}));
	let enumerations = 0;
	const base = {
		runnerToken: "runner-secret" as string | undefined,
		claimed: () => [] as string[],
		enumerate: async () => {
			enumerations += 1;
			return enumerateFor({ 1: [{ full_name: "Somarlyonks/PiG" }] })();
		},
		now: 1_000,
		cache: null,
	};

	// no runner configured
	const unconfigured = await answerRunnerRepos({
		...base,
		method: "GET",
		authorization: null,
		runnerToken: undefined,
	});
	assert.equal(unconfigured.status, 404);
	assert.equal((unconfigured.body as { error: string }).error, "no runner is configured");

	// wrong token
	const denied = await answerRunnerRepos({
		...base,
		method: "GET",
		authorization: "Bearer nope",
	});
	assert.equal(denied.status, 401);

	// wrong method, once authenticated
	const wrongMethod = await answerRunnerRepos({
		...base,
		method: "POST",
		authorization: "Bearer runner-secret",
	});
	assert.equal(wrongMethod.status, 405);

	// installations, folded, and cached
	const installations = await answerRunnerRepos({
		...base,
		method: "GET",
		authorization: "Bearer runner-secret",
	});
	assert.equal(installations.status, 200);
	assert.deepEqual(installations.body, {
		repos: ["somarlyonks/pig"],
		source: "installations",
		complete: true,
	});
	assert.deepEqual(installations.cache, {
		at: 1_000,
		repos: ["somarlyonks/pig"],
		complete: true,
	});

	const cached = await answerRunnerRepos({
		...base,
		method: "GET",
		authorization: "Bearer runner-secret",
		now: 1_000 + 59_000,
		cache: installations.cache,
		enumerate: async () => ({ repos: ["acme/new"], complete: true }),
	});
	assert.deepEqual(cached.body, {
		repos: ["somarlyonks/pig"],
		source: "installations",
		complete: true,
	});

	const refreshed = await answerRunnerRepos({
		...base,
		method: "GET",
		authorization: "Bearer runner-secret",
		now: 1_000 + 61_000,
		cache: installations.cache,
		enumerate: async () => ({ repos: ["acme/new"], complete: true }),
	});
	assert.deepEqual(refreshed.body, {
		repos: ["acme/new"],
		source: "installations",
		complete: true,
	});
});

test("an unauthenticated probe does not build GitHub clients", async () => {
	const denied = await answerRunnerRepos({
		method: "GET",
		authorization: null,
		runnerToken: "runner-secret",
		claimed: () => [],
		enumerate: async () => {
			throw new Error("must not enumerate for an unauthenticated probe");
		},
		now: 1_000,
		cache: null,
	});
	assert.equal(denied.status, 401);
});

test("a claimed repository list is served without enumerating installations", async () => {
	const answer = await answerRunnerRepos({
		method: "GET",
		authorization: "Bearer runner-secret",
		runnerToken: "runner-secret",
		claimed: () => ["acme/app"],
		enumerate: async () => {
			throw new Error("must not enumerate when the instance has a claim");
		},
		now: 1_000,
		cache: null,
	});
	assert.equal(answer.status, 200);
	assert.deepEqual(answer.body, { repos: ["acme/app"], source: "claim", complete: true });
});

test("one broken installation does not decide the answer for the others", async () => {
	const clients = {
		app: {
			rest: { apps: { listInstallations: "apps.listInstallations" } },
			paginate: async () => [
				{ id: 1, suspended_at: "2026-01-01T00:00:00Z" },
				{ id: 2, suspended_at: null },
				{ id: 3, suspended_at: null },
			],
		},
		installation: (id: number) => ({
			rest: { apps: { listReposAccessibleToInstallation: "apps.listRepos" } },
			paginate: async () => {
				if (id === 3) throw new Error("installation was deleted mid-listing");
				return [{ full_name: "acme/app" }];
			},
		}),
	} as unknown as GitHubClients;

	// The suspended installation is never asked, and the failing one is reported
	// rather than failing the whole answer: a runner that gets an error keeps its
	// last known list, so one gone installation must not look like an outage.
	const answer = await resolveServedRepos({ clients });
	assert.deepEqual(answer.repos, ["acme/app"]);
	// One installation failed, so the runner must not treat the set as the truth.
	assert.equal(answer.complete, false);
});

test("an enumeration where every installation fails is an error", async () => {
	const clients = {
		app: {
			rest: { apps: { listInstallations: "apps.listInstallations" } },
			paginate: async () => [{ id: 1, suspended_at: null }],
		},
		installation: () => ({
			rest: { apps: { listReposAccessibleToInstallation: "apps.listRepos" } },
			paginate: async () => {
				throw new Error("token creation failed");
			},
		}),
	} as unknown as GitHubClients;
	await assert.rejects(resolveServedRepos({ clients }), /token creation failed/);
});

test("the runner URL is checked where a wrong scheme can still be named", () => {
	assert.deepEqual(parseRunnerUrl("https://pig.example.com"), { url: "https://pig.example.com" });
	assert.deepEqual(parseRunnerUrl("http://127.0.0.1:8787/"), { url: "http://127.0.0.1:8787" });
	assert.deepEqual(parseRunnerUrl("ftp://pig.example.com"), {
		error: "PIG_RUNNER_URL must be http(s): ftp://pig.example.com",
	});
	assert.deepEqual(parseRunnerUrl("pig.example.com"), {
		error: "PIG_RUNNER_URL is not a URL: pig.example.com",
	});
});

test("an incomplete answer is passed on to the runner", async () => {
	const answer = await fetchServedRepos({
		pigUrl: "https://pig.example.com",
		token: "runner-secret",
		fetch: async () => Response.json({ repos: ["acme/app"], complete: false }),
	});
	assert.deepEqual(answer, { repos: ["acme/app"], complete: false });

	// A Worker that does not say is treated as complete.
	const silent = await fetchServedRepos({
		pigUrl: "https://pig.example.com",
		token: "runner-secret",
		fetch: async () => Response.json({ repos: ["acme/app"] }),
	});
	assert.deepEqual(silent, { repos: ["acme/app"], complete: true });

	// A proxy error page dressed as 200 is the same "no list" failure.
	await assert.rejects(
		fetchServedRepos({
			pigUrl: "https://pig.example.com",
			token: "runner-secret",
			fetch: async () => new Response("<html>oops</html>", { status: 200 }),
		}),
		/returned no repository list/,
	);
});

test("resolveServedRepos fetches installations concurrently up to the cap and prunes stale clients", async () => {
	const installationIds = Array.from({ length: 10 }, (_, index) => index + 1);
	let inFlight = 0;
	let maxInFlight = 0;
	let prunedActive: ReadonlySet<number> | null = null;

	const clients = {
		app: {
			rest: { apps: { listInstallations: "apps.listInstallations" } },
			paginate: async () => [
				{ id: 999, suspended_at: "2026-01-01T00:00:00Z" },
				...installationIds.map((id) => ({ id, suspended_at: null })),
			],
		},
		installation: (id: number) => ({
			rest: { apps: { listReposAccessibleToInstallation: "apps.listRepos" } },
			paginate: async () => {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 15));
				inFlight -= 1;
				return [{ full_name: `Acme/Repo-${String(id).padStart(2, "0")}` }];
			},
		}),
		pruneInstallations(activeIds: ReadonlySet<number>) {
			prunedActive = activeIds;
		},
	} as unknown as GitHubClients;

	const explicit = await resolveServedRepos({ clients, concurrency: 3 });
	assert.equal(maxInFlight, 3);
	assert.equal(explicit.complete, true);
	assert.equal(explicit.repos.length, 10);
	assert.deepEqual(
		explicit.repos,
		installationIds.map((id) => `acme/repo-${String(id).padStart(2, "0")}`),
	);
	assert.deepEqual(prunedActive, new Set(installationIds));

	inFlight = 0;
	maxInFlight = 0;
	const defaulted = await resolveServedRepos({ clients });
	assert.equal(maxInFlight, DEFAULT_INSTALLATION_CONCURRENCY);
	assert.equal(defaulted.complete, true);
	assert.equal(defaulted.repos.length, 10);
});

test("handleRunnerRepos reuses GitHubClients across refreshes and replaces them when credentials change", async () => {
	let now = 1_000;
	let createdCount = 0;
	const seenClients: GitHubClients[] = [];

	const handleRunnerRepos = createRunnerReposHandler({
		now: () => now,
		createClients: () => {
			createdCount += 1;
			return clientsFor({ 1: [{ full_name: `acme/v${createdCount}` }] });
		},
		resolveRepos: async ({ clients }) => {
			seenClients.push(clients);
			return resolveServedRepos({ clients });
		},
	});

	const baseEnv = {
		PIG_RUNNER_TOKEN: "runner-secret",
		PIG_GITHUB_APP_ID: "123",
		PIG_GITHUB_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nkey-v1\n-----END PRIVATE KEY-----",
		PIG_WEBHOOK_SECRET: "webhook-secret",
	} as unknown as CloudflareEnv;

	// Unauthenticated probe never reads the App key or constructs clients.
	const unauth = await handleRunnerRepos(reposRequest(null), {
		...baseEnv,
		PIG_GITHUB_PRIVATE_KEY: "",
	});
	assert.equal(unauth.status, 401);
	assert.equal(createdCount, 0);

	// Claimed instance never reads the App key or constructs clients.
	const claimed = await handleRunnerRepos(reposRequest("Bearer runner-secret"), {
		...baseEnv,
		PIG_REPOS: "acme/claimed",
		PIG_GITHUB_PRIVATE_KEY: "",
	});
	assert.equal(claimed.status, 200);
	assert.deepEqual(await claimed.json(), {
		repos: ["acme/claimed"],
		source: "claim",
		complete: true,
	});
	assert.equal(createdCount, 0);

	// First enumeration creates clients.
	const first = await handleRunnerRepos(reposRequest("Bearer runner-secret"), baseEnv);
	assert.equal(first.status, 200);
	assert.deepEqual(await first.json(), {
		repos: ["acme/v1"],
		source: "installations",
		complete: true,
	});
	assert.equal(createdCount, 1);

	// After cache TTL expires, identical credentials reuse the exact same GitHubClients instance.
	now += 61_000;
	const refreshed = await handleRunnerRepos(reposRequest("Bearer runner-secret"), baseEnv);
	assert.equal(refreshed.status, 200);
	assert.equal(createdCount, 1);
	assert.equal(seenClients[1], seenClients[0]);

	// Rotating the private key creates a fresh GitHubClients instance on the next refresh.
	now += 61_000;
	const rotatedKey = await handleRunnerRepos(reposRequest("Bearer runner-secret"), {
		...baseEnv,
		PIG_GITHUB_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nkey-v2\n-----END PRIVATE KEY-----",
	});
	assert.equal(rotatedKey.status, 200);
	assert.deepEqual(await rotatedKey.json(), {
		repos: ["acme/v2"],
		source: "installations",
		complete: true,
	});
	assert.equal(createdCount, 2);
	assert.notEqual(seenClients[2], seenClients[0]);

	// Changing the App ID also creates a fresh GitHubClients instance.
	now += 61_000;
	const rotatedApp = await handleRunnerRepos(reposRequest("Bearer runner-secret"), {
		...baseEnv,
		PIG_GITHUB_APP_ID: "456",
		PIG_GITHUB_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nkey-v2\n-----END PRIVATE KEY-----",
	});
	assert.equal(rotatedApp.status, 200);
	assert.equal(createdCount, 3);
	assert.notEqual(seenClients[3], seenClients[2]);
});

test("createGitHubClients caches installation clients and prunes removed installations", () => {
	const clients = createGitHubClients({
		appId: 123,
		privateKey: "-----BEGIN PRIVATE KEY-----\nkey-v1\n-----END PRIVATE KEY-----",
	});
	const inst1 = clients.installation(1);
	const inst2 = clients.installation(2);
	assert.equal(clients.installation(1), inst1);
	assert.equal(clients.installation(2), inst2);

	clients.pruneInstallations?.(new Set([2]));
	assert.equal(clients.installation(2), inst2);
	assert.notEqual(clients.installation(1), inst1);
});

test("createGitHubClients evicts the least-recently-used installation client when exceeding the cap", () => {
	const clients = createGitHubClients({
		appId: 123,
		privateKey: "-----BEGIN PRIVATE KEY-----\nkey-v1\n-----END PRIVATE KEY-----",
	});
	const first = clients.installation(1);
	const second = clients.installation(2);
	for (let id = 3; id <= DEFAULT_MAX_INSTALLATION_CLIENTS; id += 1) {
		clients.installation(id);
	}
	// Refresh installation 1 so installation 2 becomes the least-recently-used entry.
	assert.equal(clients.installation(1), first);

	// Inserting one more installation evicts installation 2 while keeping installation 1.
	clients.installation(DEFAULT_MAX_INSTALLATION_CLIENTS + 1);
	assert.equal(clients.installation(1), first);
	assert.notEqual(clients.installation(2), second);
});

test("resolveServedRepos shares the concurrency budget across multiple multi-page installations", async () => {
	const installationIds = [1, 2, 3, 4];
	const pagesPerInstallation = 4;

	const buildClients = (failing?: { installationId: number; page: number }) => {
		let inFlight = 0;
		let maxInFlight = 0;
		const instrumentedFetch: typeof globalThis.fetch = async (input, init) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			try {
				await new Promise((resolve) => setTimeout(resolve, 15));
				const url = new URL(String(input));
				const page = Number(url.searchParams.get("page") ?? "1");

				if (url.pathname === "/app/installations") {
					if (page === 1) {
						return Response.json(
							[
								{ id: 1, suspended_at: null },
								{ id: 2, suspended_at: null },
							],
							{
								headers: {
									link: '<https://api.github.com/app/installations?per_page=100&page=2>; rel="next", <https://api.github.com/app/installations?per_page=100&page=2>; rel="last"',
								},
							},
						);
					}
					return Response.json([
						{ id: 3, suspended_at: null },
						{ id: 4, suspended_at: null },
					]);
				}

				if (url.pathname === "/installation/repositories") {
					const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? "";
					const installationId = Number(auth.replace("Bearer inst-", ""));
					if (
						failing &&
						failing.installationId === installationId &&
						failing.page === page
					) {
						return Response.json({ message: "installation error" }, { status: 500 });
					}
					const headers =
						page === 1
							? {
									link: `<https://api.github.com/installation/repositories?per_page=100&page=2>; rel="next", <https://api.github.com/installation/repositories?per_page=100&page=${pagesPerInstallation}>; rel="last"`,
								}
							: undefined;
					return Response.json(
						{
							total_count: pagesPerInstallation,
							repositories: [
								{
									full_name: `Org-${installationId}/Repo-P${page}`,
									default_branch: "main",
									archived: false,
								},
							],
						},
						headers ? { headers } : undefined,
					);
				}

				return new Response("Not Found", { status: 404 });
			} finally {
				inFlight -= 1;
			}
		};

		const app = createGitHubClient({
			getToken: async () => "app-jwt",
			fetch: instrumentedFetch,
		});
		const clients: GitHubClients = {
			app,
			installation: (id: number) =>
				createGitHubClient({
					getToken: async () => `inst-${id}`,
					fetch: instrumentedFetch,
				}),
		};
		return { clients, getMaxInFlight: () => maxInFlight };
	};

	const expectedRepos = installationIds
		.flatMap((id) =>
			Array.from({ length: pagesPerInstallation }, (_, idx) => `org-${id}/repo-p${idx + 1}`),
		)
		.sort();

	// 1. Default concurrency (5): nested multi-page fan-out across 4 installations never exceeds 5.
	const defaulted = buildClients();
	const defaultResult = await resolveServedRepos({ clients: defaulted.clients });
	assert.equal(defaultResult.complete, true);
	assert.deepEqual(defaultResult.repos, expectedRepos);
	assert.ok(
		defaulted.getMaxInFlight() >= 2 &&
			defaulted.getMaxInFlight() <= DEFAULT_INSTALLATION_CONCURRENCY,
		`Expected maxInFlight in [2, ${DEFAULT_INSTALLATION_CONCURRENCY}], got ${defaulted.getMaxInFlight()}`,
	);

	// 2. Explicit concurrency cap (3) is respected across all installations and their pages.
	const capped = buildClients();
	const cappedResult = await resolveServedRepos({ clients: capped.clients, concurrency: 3 });
	assert.equal(cappedResult.complete, true);
	assert.deepEqual(cappedResult.repos, expectedRepos);
	assert.equal(capped.getMaxInFlight(), 3);

	// 3. A failed page in one installation preserves partial-failure handling for the others.
	const partial = buildClients({ installationId: 2, page: 3 });
	const partialResult = await resolveServedRepos({ clients: partial.clients, concurrency: 4 });
	assert.equal(partialResult.complete, false);
	assert.deepEqual(
		partialResult.repos,
		expectedRepos.filter((repo) => !repo.startsWith("org-2/")),
	);
	assert.ok(partial.getMaxInFlight() <= 4);
});
