import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitHubClient as Octokit } from "../src/github/app.ts";
import {
	DEFAULT_REPO_METADATA_TTL_MS,
	RepoMetadataLoader,
} from "../src/github/repo.ts";

test("RepoMetadataLoader caches settled RepositoryInfo within TTL using canonical repository keys", async () => {
	let now = 1_000_000;
	let getCalls = 0;
	const octokit = {
		repos: {
			get: async ({ owner, repo }: { owner: string; repo: string }) => {
				getCalls += 1;
				return {
					data: {
						full_name: `${owner}/${repo}`,
						default_branch: "main",
						archived: false,
					},
				};
			},
		},
	} as unknown as Octokit;

	const loader = new RepoMetadataLoader({ now: () => now });
	const first = await loader.get(octokit, "Acme/App");
	assert.equal(getCalls, 1);
	assert.deepEqual(first, {
		owner: "Acme",
		name: "App",
		fullName: "Acme/App",
		defaultBranch: "main",
		archived: false,
	});

	// Mixed-case and whitespace variants resolve to the same canonical cache entry.
	now += DEFAULT_REPO_METADATA_TTL_MS - 1;
	const second = await loader.get(octokit, "acme/app");
	const third = await loader.get(octokit, " ACME/APP ");
	assert.equal(getCalls, 1);
	assert.deepEqual(second, first);
	assert.deepEqual(third, first);
});

test("RepoMetadataLoader expires entries at the TTL boundary and refreshes on success", async () => {
	let now = 10_000;
	let getCalls = 0;
	let defaultBranch = "main";
	const octokit = {
		repos: {
			get: async () => {
				getCalls += 1;
				return {
					data: {
						full_name: "acme/app",
						default_branch: defaultBranch,
						archived: false,
					},
				};
			},
		},
	} as unknown as Octokit;

	const loader = new RepoMetadataLoader({ ttlMs: 60_000, now: () => now });
	const first = await loader.get(octokit, "acme/app");
	assert.equal(first.defaultBranch, "main");
	assert.equal(getCalls, 1);

	defaultBranch = "trunk";
	now += 59_999;
	const stillWarm = await loader.get(octokit, "acme/app");
	assert.equal(stillWarm.defaultBranch, "main");
	assert.equal(getCalls, 1);

	// Exact expiry boundary triggers a fresh fetch and refreshes the cache.
	now += 1;
	const refreshed = await loader.get(octokit, "acme/app");
	assert.equal(refreshed.defaultBranch, "trunk");
	assert.equal(getCalls, 2);

	now += 30_000;
	const warmAgain = await loader.get(octokit, "acme/app");
	assert.equal(warmAgain.defaultBranch, "trunk");
	assert.equal(getCalls, 2);
});

test("RepoMetadataLoader does not cache failed octokit.repos.get responses", async () => {
	let now = 50_000;
	let getCalls = 0;
	let shouldFail = true;
	const octokit = {
		repos: {
			get: async () => {
				getCalls += 1;
				if (shouldFail) {
					throw Object.assign(new Error("GitHub 502"), { status: 502 });
				}
				return {
					data: {
						full_name: "acme/app",
						default_branch: "main",
						archived: false,
					},
				};
			},
		},
	} as unknown as Octokit;

	const loader = new RepoMetadataLoader({ ttlMs: 60_000, now: () => now });
	await assert.rejects(() => loader.get(octokit, "acme/app"), /GitHub 502/);
	assert.equal(getCalls, 1);

	// Retry immediately at the same timestamp must call GitHub again.
	shouldFail = false;
	const loaded = await loader.get(octokit, "acme/app");
	assert.equal(getCalls, 2);
	assert.equal(loaded.defaultBranch, "main");

	// Expire and fail again: must not return stale data or cache the failure.
	now += 60_000;
	shouldFail = true;
	await assert.rejects(() => loader.get(octokit, "acme/app"), /GitHub 502/);
	assert.equal(getCalls, 3);

	shouldFail = false;
	const recovered = await loader.get(octokit, "acme/app");
	assert.equal(getCalls, 4);
	assert.equal(recovered.defaultBranch, "main");
});

test("RepoMetadataLoader caches only settled values and never shares in-flight promises", async () => {
	let now = 1_000;
	let getCalls = 0;
	const resolvers: Array<() => void> = [];
	const octokit = {
		repos: {
			get: async () => {
				getCalls += 1;
				await new Promise<void>((resolve) => {
					resolvers.push(resolve);
				});
				return {
					data: {
						full_name: "acme/app",
						default_branch: "main",
						archived: false,
					},
				};
			},
		},
	} as unknown as Octokit;

	const loader = new RepoMetadataLoader({ ttlMs: 60_000, now: () => now });
	const p1 = loader.get(octokit, "acme/app");
	const p2 = loader.get(octokit, "acme/app");
	assert.equal(getCalls, 2, "concurrent cold calls must not share an in-flight I/O promise");

	for (const resolve of resolvers) resolve();
	const [r1, r2] = await Promise.all([p1, p2]);
	assert.deepEqual(r1, r2);

	const r3 = await loader.get(octokit, "acme/app");
	assert.equal(getCalls, 2, "subsequent call after settlement should hit cache");
	assert.deepEqual(r3, r1);
});
