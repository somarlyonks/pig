import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultRepoConfig, parseRepoConfig } from "../src/repo-config.ts";

test("returns defaults for an empty config", () => {
	const defaults = defaultRepoConfig(20);
	const result = parseRepoConfig("", defaults);
	assert.deepEqual(result.warnings, []);
	assert.equal(result.config.review.auto, true);
	assert.equal(result.config.agent.timeoutMinutes, 20);
	assert.deepEqual(result.config.permissions.allow, []);
});

test("applies nested overrides and normalizes permissions", () => {
	const defaults = defaultRepoConfig();
	const result = parseRepoConfig(
		`version: 1
agent:
  model: sonnet:high
  thinking: high
  timeout_minutes: 45
review:
  auto: false
  skip_drafts: false
  request_changes_on: any
  allow_approve: true
  max_findings: 12
work:
  branch_prefix: bot/
  allow_workflow_changes: true
release:
  tag_prefix: ""
  draft: true
permissions:
  allow: [Alice, alice, Bad_User]
`,
		defaults,
	);
	assert.equal(result.config.agent.model, "sonnet:high");
	assert.equal(result.config.agent.thinking, "high");
	assert.equal(result.config.agent.timeoutMinutes, 45);
	assert.equal(result.config.review.auto, false);
	assert.equal(result.config.review.skipDrafts, false);
	assert.equal(result.config.review.requestChangesOn, "any");
	assert.equal(result.config.review.allowApprove, true);
	assert.equal(result.config.review.maxFindings, 12);
	assert.equal(result.config.work.branchPrefix, "bot/");
	assert.equal(result.config.work.allowWorkflowChanges, true);
	assert.deepEqual(result.config.permissions.allow, ["alice"]);
	assert.equal(result.warnings.length, 1);
});

test("reports invalid values and keeps defaults", () => {
	const defaults = defaultRepoConfig();
	const result = parseRepoConfig(
		`review:
  request_changes_on: sometimes
  max_findings: 0
work:
  branch_prefix: ../escape/
permissions:
  allow: "alice"
`,
		defaults,
	);
	assert.equal(result.config.review.requestChangesOn, "blocker");
	assert.equal(result.config.review.maxFindings, 30);
	assert.equal(result.config.work.branchPrefix, "pig/");
	assert.deepEqual(result.config.permissions.allow, []);
	assert.equal(result.warnings.length, 4);
});

test("falls back on malformed YAML", () => {
	const defaults = defaultRepoConfig();
	const result = parseRepoConfig("review: [unclosed", defaults);
	assert.deepEqual(result.config, defaults);
	assert.equal(result.warnings.length, 1);
	assert.match(result.warnings[0] ?? "", /Invalid YAML/);
});

test("supports inline comments, full-line comments, CRLF endings, and document markers", () => {
	const defaults = defaultRepoConfig();
	const input = [
		"---",
		"# Repository configuration",
		"version: 1 # schema version",
		"agent:",
		"  model: anthropic/claude-sonnet-4-5 # inline comment",
		"  thinking: high",
		"  timeout_minutes: 25 # minutes",
		"review: # review section",
		"  auto: true # enabled",
		"  request_changes_on: never # blocker | any | never",
		"work:",
		"  branch_prefix: pig/ # trailing slash",
		"permissions:",
		"  allow: [] # empty flow list",
		"...",
		"# trailing comment",
	].join("\r\n");
	const result = parseRepoConfig(input, defaults);
	assert.deepEqual(result.warnings, []);
	assert.equal(result.config.agent.model, "anthropic/claude-sonnet-4-5");
	assert.equal(result.config.agent.thinking, "high");
	assert.equal(result.config.agent.timeoutMinutes, 25);
	assert.equal(result.config.review.auto, true);
	assert.equal(result.config.review.requestChangesOn, "never");
	assert.equal(result.config.work.branchPrefix, "pig/");
	assert.deepEqual(result.config.permissions.allow, []);
});

test("supports block lists at indented and key-aligned indentation", () => {
	const defaults = defaultRepoConfig();
	const indented = parseRepoConfig(
		`permissions:
  allow:
    - Alice
    - bob-1
    - "charlie"
`,
		defaults,
	);
	assert.deepEqual(indented.warnings, []);
	assert.deepEqual(indented.config.permissions.allow, ["alice", "bob-1", "charlie"]);

	const aligned = parseRepoConfig(
		`permissions:
  allow:
  - alice
  - bob
work:
  branch_prefix: bot/
`,
		defaults,
	);
	assert.deepEqual(aligned.warnings, []);
	assert.deepEqual(aligned.config.permissions.allow, ["alice", "bob"]);
	assert.equal(aligned.config.work.branchPrefix, "bot/");
});

test("supports quoted strings with # characters, colons, and escapes", () => {
	const defaults = defaultRepoConfig();
	const result = parseRepoConfig(
		`agent:
  model: "openai/gpt-5:high # not a comment" # real comment
  thinking: 'low''s # still quoted' # trailing comment
work:
  branch_prefix: "pig\\x2f"
permissions:
  allow: ["alice", 'bob'] # flow list with quotes
`,
		defaults,
	);
	assert.deepEqual(result.warnings, []);
	assert.equal(result.config.agent.model, "openai/gpt-5:high # not a comment");
	assert.equal(result.config.agent.thinking, "low's # still quoted");
	assert.equal(result.config.work.branchPrefix, "pig/");
	assert.deepEqual(result.config.permissions.allow, ["alice", "bob"]);
});

test("tolerates unknown nested sections and empty values", () => {
	const defaults = defaultRepoConfig();
	const result = parseRepoConfig(
		`version: 1
agent:
  model:
custom:
  nested:
    flag: true
    items:
      - one
      - two
review:
  allow_approve: true
`,
		defaults,
	);
	assert.deepEqual(result.warnings, ["agent.model must be a string"]);
	assert.equal(result.config.agent.model, null);
	assert.equal(result.config.review.allowApprove, true);
});

test("reports non-mapping roots cleanly", () => {
	const defaults = defaultRepoConfig();
	for (const input of ["just-a-scalar", "- alice\n- bob\n", "# comment only\n", "---\n...\n"]) {
		const result = parseRepoConfig(input, defaults);
		assert.deepEqual(result.config, defaults);
		assert.deepEqual(result.warnings, ["Configuration must be a YAML mapping"]);
	}
});

test("falls back with Invalid YAML on malformed syntax", () => {
	const defaults = defaultRepoConfig();
	const malformedCases = [
		'agent:\n  model: "unterminated',
		"agent:\n  model: 'unterminated",
		"agent:\n\tmodel: sonnet",
		"agent:\n  model: sonnet\n  not a mapping line",
		"permissions:\n  allow: [alice, , bob]",
		"agent:\n  model: |\n    multiline",
	];
	for (const input of malformedCases) {
		const result = parseRepoConfig(input, defaults);
		assert.deepEqual(result.config, defaults);
		assert.equal(result.warnings.length, 1);
		assert.match(result.warnings[0] ?? "", /^Invalid YAML:/);
	}
});

test("warns on invalid permissions.allow usernames while keeping valid deduplicated entries", () => {
	const defaults = defaultRepoConfig();
	const tooLong = "a".repeat(40);
	const result = parseRepoConfig(
		`permissions:
  allow:
    - " Alice "
    - -leading-hyphen
    - bad_underscore
    - ""
    - ${tooLong}
    - alice
    - bob-1
`,
		defaults,
	);
	assert.deepEqual(result.config.permissions.allow, ["alice", "bob-1"]);
	assert.deepEqual(result.warnings, ["permissions.allow contains invalid GitHub usernames"]);
});

test("warns and keeps defaults when permissions.allow contains non-string entries", () => {
	const defaults = defaultRepoConfig();
	defaults.permissions.allow = ["existing"];
	const result = parseRepoConfig(
		`permissions:
  allow: [alice, 123]
`,
		defaults,
	);
	assert.deepEqual(result.config.permissions.allow, ["existing"]);
	assert.deepEqual(result.warnings, ["permissions.allow must be a list of GitHub usernames"]);
});

