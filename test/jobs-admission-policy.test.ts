import { test } from "node:test";
import assert from "node:assert/strict";
import {
	isControlJobRequest,
	isIntentJobRequest,
	isJobRequest,
	isReviewJobRequest,
	isWorkJobRequest,
} from "../src/jobs/admission.ts";
import { actorIgnoreReason, isOwnBot, repoServed } from "../src/jobs/policy.ts";
import type { JobSource } from "../src/jobs/types.ts";

const ISSUE_SOURCE: JobSource = { type: "issue", number: 7, title: "Bug" };
const PR_SOURCE: JobSource = { type: "pull_request", number: 12, title: "Fix" };
const GENERATED_SOURCE: JobSource = { type: "generated", number: null, title: "Task" };
const REPO_SOURCE: JobSource = { type: "repository", number: null, title: null };

const BASE_REQUEST = {
	origin: "github",
	actor: "alice",
	receivedAt: 1_700_000_000_000,
	trigger: {
		commentId: 101,
		commentBody: "@pig work",
		commentAuthor: "alice",
		reviewComment: null,
	},
};

test("per-variant JobRequest guards validate each variant's source and fields", () => {
	assert.equal(isWorkJobRequest({ target: "new", instructions: "fix it" }, ISSUE_SOURCE), true);
	assert.equal(isWorkJobRequest({ target: "head", instructions: "fix it" }, PR_SOURCE), true);
	assert.equal(isWorkJobRequest({ target: "new", instructions: "fix it" }, GENERATED_SOURCE), true);
	assert.equal(isWorkJobRequest({ target: "new", instructions: "fix it" }, REPO_SOURCE), false);
	assert.equal(isWorkJobRequest({ target: "invalid", instructions: "fix it" }, ISSUE_SOURCE), false);

	assert.equal(isReviewJobRequest({ auto: true, headSha: "abc123", focus: null }, PR_SOURCE), true);
	assert.equal(
		isReviewJobRequest({ auto: true, headSha: "abc123", focus: null }, ISSUE_SOURCE),
		false,
	);
	assert.equal(isReviewJobRequest({ auto: "yes", headSha: "abc123", focus: null }, PR_SOURCE), false);

	assert.equal(isControlJobRequest({ action: "cancel", message: null }), true);
	assert.equal(isControlJobRequest({ action: "notice", message: "hello" }), true);
	assert.equal(isControlJobRequest({ action: "unknown", message: null }), false);
	assert.equal(isControlJobRequest({ action: "notice", message: 42 }), false);

	assert.equal(isIntentJobRequest({ text: "please look" }, ISSUE_SOURCE), true);
	assert.equal(isIntentJobRequest({ text: "please look", threadBody: null }, PR_SOURCE), true);
	assert.equal(isIntentJobRequest({ text: "please look", threadBody: "body" }, PR_SOURCE), true);
	assert.equal(isIntentJobRequest({ text: "please look" }, GENERATED_SOURCE), false);
	assert.equal(isIntentJobRequest({ text: "please look", threadBody: 123 }, ISSUE_SOURCE), false);
});

test("isJobRequest delegates to base and per-variant validators", () => {
	assert.equal(
		isJobRequest(
			{ ...BASE_REQUEST, kind: "work", source: ISSUE_SOURCE, target: "new", instructions: "do it" },
			"work",
		),
		true,
	);
	assert.equal(
		isJobRequest(
			{ ...BASE_REQUEST, kind: "work", source: ISSUE_SOURCE, target: "new", instructions: "do it" },
			"review",
		),
		false,
	);
	assert.equal(
		isJobRequest(
			{ ...BASE_REQUEST, kind: "control", source: REPO_SOURCE, action: "help", message: null },
			"control",
		),
		true,
	);
});

test("policy helpers evaluate repoServed, actorIgnoreReason, and isOwnBot", () => {
	assert.equal(repoServed([], "acme/app"), true);
	assert.equal(repoServed(["acme/app"], "ACME/APP"), true);
	assert.equal(repoServed(["acme/other"], "acme/app"), false);

	assert.equal(actorIgnoreReason([], "alice"), null);
	assert.equal(actorIgnoreReason(["Alice"], "alice"), null);
	assert.equal(actorIgnoreReason(["bob"], "alice"), "actor not allowed");
	assert.equal(actorIgnoreReason([], "dependabot[bot]"), "bot author");
	assert.equal(actorIgnoreReason([], "helper", { userType: "Bot" }), "bot author");
	assert.equal(
		actorIgnoreReason(["dependabot[bot]"], "dependabot[bot]", { userType: "Bot" }),
		"bot author",
	);
	assert.equal(
		actorIgnoreReason(["dependabot[bot]"], "Dependabot[bot]", {
			userType: "Bot",
			allowExplicitBot: true,
		}),
		null,
	);

	assert.equal(isOwnBot("pig[bot]", "pig"), true);
	assert.equal(isOwnBot("PiG[bot]", "PIG"), true);
	assert.equal(isOwnBot("other[bot]", "pig"), false);
});
