import { test } from "node:test";
import assert from "node:assert/strict";
import { findMention, parseMentionCommand } from "../src/webhooks/commands.ts";

test("finds an app mention at the start or after whitespace", () => {
	assert.deepEqual(findMention("@pig review", "pig"), { index: 0, length: 4 });
	assert.deepEqual(findMention("please @pig review this", "pig"), { index: 6, length: 5 });
	assert.deepEqual(findMention("/pig review", "pig"), { index: 0, length: 4 });
	assert.equal(findMention("mail me at a@pig.dev", "pig"), null);
	assert.equal(findMention("@piggy review", "pig"), null);
	assert.deepEqual(findMention("@PIG review", "pig"), { index: 0, length: 4 });
});

test("parses help, status, and cancel commands", () => {
	assert.deepEqual(parseMentionCommand("@pig", "pig"), { kind: "help" });
	assert.deepEqual(parseMentionCommand("@pig help", "pig"), { kind: "help" });
	assert.deepEqual(parseMentionCommand("@pig status", "pig"), { kind: "status" });
	assert.deepEqual(parseMentionCommand("@pig cancel", "pig"), { kind: "cancel" });
	assert.deepEqual(parseMentionCommand("@pig stop", "pig"), { kind: "cancel" });
});

test("parses review focus and plain work requests", () => {
	assert.deepEqual(parseMentionCommand("@pig review", "pig"), {
		kind: "review",
		focus: null,
	});
	assert.deepEqual(parseMentionCommand("@pig review security and migrations", "pig"), {
		kind: "review",
		focus: "security and migrations",
	});
	assert.deepEqual(parseMentionCommand("@pig fix the failing tests", "pig"), {
		kind: "work",
		instructions: "the failing tests",
	});
	assert.deepEqual(parseMentionCommand("@pig add unit tests for the parser", "pig"), {
		kind: "work",
		instructions: "add unit tests for the parser",
	});
	assert.deepEqual(parseMentionCommand("@pig implement retries", "pig"), {
		kind: "work",
		instructions: "retries",
	});
});

test("returns null when the app is not mentioned", () => {
	assert.equal(parseMentionCommand("looks good to me", "pig"), null);
});

test("accepts the bot-style mention @slug[bot]", () => {
	const status = parseMentionCommand("@pig[bot] status", "pig");
	assert.deepEqual(status, { kind: "status" });
	const review = parseMentionCommand("@pig[bot] review focus on tests", "pig");
	assert.deepEqual(review, { kind: "review", focus: "focus on tests" });
	const work = parseMentionCommand("@pig[bot] add tests", "pig");
	assert.deepEqual(work, { kind: "work", instructions: "add tests" });
});

test("does not treat a longer slug as a mention of a shorter one", () => {
	// "@pig" must not match inside "@pig-durable": the command word would become
	// "-durable status" and turn into a work request.
	assert.equal(parseMentionCommand("@pig-durable status", "pig"), null);
	assert.equal(parseMentionCommand("@pig-durable[bot] status", "pig"), null);
	assert.deepEqual(parseMentionCommand("@pig-durable status", "pig-durable"), { kind: "status" });
});

test("mention length covers the [bot] suffix", () => {
	const mention = findMention("@pig[bot] status", "pig");
	assert.ok(mention);
	assert.equal("@pig[bot] status".slice(mention.index + mention.length).trim(), "status");
});
