import { test } from "node:test";
import assert from "node:assert/strict";
import { parseYamlSubset } from "../src/yaml-subset.ts";

test("strips inline comments after apostrophes in plain scalars and list items", () => {
	assert.deepEqual(
		parseYamlSubset("model: it's # note\nallow:\n  - it's # note\n"),
		{ model: "it's", allow: ["it's"] },
	);
	assert.deepEqual(
		parseYamlSubset("model: Anthropic's model # note\n"),
		{ model: "Anthropic's model" },
	);
	assert.deepEqual(
		parseYamlSubset('model: "a # b" # note\nsingle: \'c # d\' # note\n'),
		{ model: "a # b", single: "c # d" },
	);
});

test("parses flow lists with apostrophes, quoted commas, trailing commas, and nesting", () => {
	assert.deepEqual(parseYamlSubset("allow: [it's, bob]\n"), {
		allow: ["it's", "bob"],
	});
	assert.deepEqual(
		parseYamlSubset('allow: ["a, b", it\'s, \'c\'\'d\'] # trailing comment\n'),
		{ allow: ["a, b", "it's", "c'd"] },
	);
	assert.deepEqual(parseYamlSubset("allow: [a, b,]\n"), {
		allow: ["a", "b"],
	});
	assert.deepEqual(parseYamlSubset('nested: [["a]b", it\'s], "c"]\n'), {
		nested: [["a]b", "it's"], "c"],
	});
	assert.throws(() => parseYamlSubset("allow: [a, , b]\n"), /Empty flow item \(line 1\)/);
});

test("strips comments before scanning mapping keys and sequence items", () => {
	assert.equal(parseYamlSubset("agent # note: hi\n"), "agent");
	assert.deepEqual(parseYamlSubset("- # note: hi\n"), [null]);
	assert.deepEqual(parseYamlSubset("--- # start\nkey: value # end\n... # done\n"), {
		key: "value",
	});
});

test("supports quoted keys and rejects trailing characters after quoted scalars", () => {
	assert.deepEqual(
		parseYamlSubset('"a: b": 1\n\'c # d\': true\n"e\\"f": "g # h" # comment\n'),
		{ "a: b": 1, "c # d": true, 'e"f': "g # h" },
	);
	assert.throws(
		() => parseYamlSubset('key: "a" "b"\n'),
		/Unexpected trailing characters \(line 1\)/,
	);
});

test("handles __proto__ keys without prototype pollution", () => {
	const parsed = parseYamlSubset("__proto__:\n  polluted: true\nsafe: 1\n") as Record<string, unknown>;
	assert.equal(({} as { polluted?: unknown }).polluted, undefined);
	assert.equal(Object.hasOwn(parsed, "__proto__"), true);
	assert.deepEqual(Object.getOwnPropertyDescriptor(parsed, "__proto__")?.value, {
		polluted: true,
	});
	assert.equal(parsed.safe, 1);
});

test("reports exact line numbers on syntax errors and unsupported constructs", () => {
	assert.throws(
		() => parseYamlSubset("version: 1\n\tagent: x\n"),
		/Tab indentation not allowed \(line 2\)/,
	);
	assert.throws(
		() => parseYamlSubset("version: 1\nagent:\n  allow: [unclosed\n"),
		/Unclosed flow sequence \(line 3\)/,
	);
	assert.throws(
		() => parseYamlSubset('version: 1\nmodel: "unterminated\n'),
		/Unterminated quoted string \(line 2\)/,
	);
	assert.throws(
		() => parseYamlSubset("version: 1\nagent: {model: x}\n"),
		/Unsupported or unclosed flow mapping \(line 2\)/,
	);
	assert.throws(
		() => parseYamlSubset("model: first\n  second\n"),
		/Unexpected indentation \(line 2\)/,
	);
	assert.throws(
		() => parseYamlSubset("version: 1\n---\nversion: 2\n"),
		/Multiple YAML documents unsupported \(line 2\)/,
	);
	assert.throws(
		() => parseYamlSubset("version: 1\n...\nversion: 2\n"),
		/Multiple YAML documents unsupported \(line 3\)/,
	);
	assert.deepEqual(parseYamlSubset("empty: {}\n"), { empty: {} });
});
