import { test } from "node:test";
import assert from "node:assert/strict";
import {
	isRepositoryName,
	parseRepoList,
	repoDigest,
	repoKey,
	servesRepo,
} from "../src/repositories.ts";
import { parseServedRepos } from "../src/config.ts";
import { planDispatch } from "../src/dispatch/plan.ts";
import { planWebhook } from "../src/webhooks/plan.ts";

test("folds a repository name to one canonical key", () => {
	assert.equal(repoKey("somarlyonks/pig"), "somarlyonks/pig");
	assert.equal(repoKey("Somarlyonks/PIG"), "somarlyonks/pig");
	assert.equal(repoKey("  Somarlyonks/PIG  "), "somarlyonks/pig");
});

test("accepts a repository name in any spelling", () => {
	assert.equal(isRepositoryName("acme/app"), true);
	assert.equal(isRepositoryName("Acme/App.js"), true);
	assert.equal(isRepositoryName("acme"), false);
	assert.equal(isRepositoryName("acme/app/extra"), false);
	assert.equal(isRepositoryName("acme/app with space"), false);
	assert.equal(isRepositoryName(undefined), false);
});

test("the served-repository allowlist keeps one key per repository", () => {
	assert.deepEqual(parseServedRepos("Somarlyonks/PIG, acme/App"), [
		"somarlyonks/pig",
		"acme/app",
	]);
	assert.deepEqual(parseServedRepos(""), []);
	assert.deepEqual(parseServedRepos(undefined), []);
	// The empty list means "serve every repository", so a typo must not reach it.
	assert.throws(() => parseServedRepos("acme/app/"), /PIG_REPOS entry "acme\/app\/"/);
});

test("a webhook and a console claim admit one repository under one key", () => {
	// These are the two paths that can name the same repository: GitHub sends its
	// own `full_name`, a console sends what a person typed. Durable state, the
	// repository chain, and runner briefs are keyed by `repo`, so a difference here
	// is a difference in which storage the job lands in.
	const webhook = planWebhook(
		"issue_comment",
		{
			action: "created",
			repository: { full_name: "Somarlyonks/PiG" },
			installation: { id: 42 },
			issue: {
				number: 7,
				title: "A thing",
				body: "A body",
				user: { login: "alice" },
			},
			comment: {
				id: 1001,
				body: "@pig help",
				user: { login: "alice", type: "User" },
				author_association: "MEMBER",
			},
		},
		"pig",
		1_000,
		[],
		[],
	);
	const dispatch = planDispatch(
		{
			capability: "pig.work",
			params: { repo: "sOMARLYONKS/pig", instructions: "Add a test" },
			dispatchKey: "console-1",
			actor: "alice",
			receivedAt: 1_000,
			notAfter: null,
		},
		42,
	);
	if (webhook.kind !== "admit") throw new Error("expected an admission");
	if (dispatch.kind !== "admit") throw new Error("expected an admission");
	assert.equal(webhook.admission.repo, "somarlyonks/pig");
	assert.equal(dispatch.admission.repo, webhook.admission.repo);
});

test("a repository list fails loudly instead of silently widening", () => {
	// An empty allowlist means "serve every repository", so a typo must not parse
	// down to an empty list: it has to be an error naming the variable and entry.
	assert.deepEqual(parseRepoList("Acme/App, acme/app", "PIG_REPOS"), ["acme/app"]);
	assert.deepEqual(parseRepoList("", "PIG_REPOS"), []);
	assert.deepEqual(parseRepoList(undefined, "PIG_REPOS"), []);
	assert.throws(() => parseRepoList("acme/app/", "PIG_REPOS"), /PIG_REPOS entry "acme\/app\/"/);
	assert.throws(() => parseRepoList("acme", "PIG_REPOS"), /must be owner\/repo/);
	assert.throws(
		() => parseRepoList("acme/app, acme/app/wiki", "PIG_RUNNER_REPOS"),
		/PIG_RUNNER_REPOS entry "acme\/app\/wiki"/,
	);
});

test("brief ids and mirror directories share one digest per repository", () => {
	// The runner keys its cached brief state and its bare mirrors by digest; one
	// digest for both keeps a repository in one key space whatever the spelling.
	assert.equal(repoDigest("Acme/App"), repoDigest("acme/app"));
	assert.notEqual(repoDigest("acme/app"), repoDigest("acme/other"));

	// Pinned so a change of digest is a deliberate act: existing brief caches and
	// mirrors are keyed by it.
	assert.equal(repoDigest("acme/app"), "5f89da0438fa1b1767532b58bd38cda2");
});

test("a digest stays short enough to be a filename", () => {
	// `owner` is at most 39 characters and `name` at most 100; both brief ids and
	// mirror directories append to the digest, inside a 255-byte filename limit.
	const longest = `${"a".repeat(39)}/${"b".repeat(100)}`;
	assert.equal(repoDigest(longest).length, 32);
	assert.match(repoDigest(longest), /^[0-9a-f]{32}$/);
	// a mirror directory stays well inside the limit even with its suffix
	assert.ok(`_mirrors/${repoDigest(longest)}.git`.length < 64);
});

test("a path-shaped name is not a repository name", () => {
	assert.equal(isRepositoryName("../.."), false);
	assert.equal(
		servesRepo(["Acme/APP"], "acme/app"),
		true,
		"A served list written in any spelling still names its repository",
	);
	assert.equal(servesRepo([], "acme/app"), false);
	assert.equal(servesRepo(["acme/other"], "acme/app"), false);
	assert.equal(isRepositoryName("acme/.."), false);
	assert.equal(isRepositoryName("./app"), false);
	// real repositories may start with a dot
	assert.equal(isRepositoryName(".github/workflows"), true);
});
