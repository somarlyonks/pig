import { test } from "node:test";
import assert from "node:assert/strict";
import type { Octokit } from "@octokit/rest";
import type { GitHubClients } from "../src/github/app.ts";
import { answerRunnerRepos } from "../src/cloudflare/runner-repos.ts";
import { resolveServedRepos } from "../src/github/served-repos.ts";
import {
	fetchServedRepos,
	legacyRepoListWarning,
	parseRunnerUrl,
} from "../src/runner/repos.ts";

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

test("a leftover per-runner repository list is reported, not obeyed", () => {
	assert.equal(legacyRepoListWarning(undefined), null);
	assert.equal(legacyRepoListWarning("   "), null);
	assert.equal(legacyRepoListWarning(""), null);
	assert.match(
		legacyRepoListWarning("owner/name") ?? "",
		/the Worker lists the repositories/,
	);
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
