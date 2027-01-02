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

test("handles empty nested block items and nested blocks under empty sequence entries", () => {
	assert.deepEqual(
		parseYamlSubset("items:\n  -\n  - value\n  -\n    nested: 1\n  -\nempty_key:\nsibling: true\n"),
		{
			items: [null, "value", { nested: 1 }, null],
			empty_key: null,
			sibling: true,
		},
	);
	assert.deepEqual(
		parseYamlSubset("-\n  - a\n  - b\n-\n"),
		[["a", "b"], null],
	);
});

test("parses key-aligned block sequences after mappings and preserves following keys", () => {
	assert.deepEqual(
		parseYamlSubset("first: 1\nallow:\n- alice\n- bob\nafter: 2\n"),
		{
			first: 1,
			allow: ["alice", "bob"],
			after: 2,
		},
	);
	assert.deepEqual(
		parseYamlSubset("permissions:\n  allow:\n  - alice\n  - bob\n  other: true\n"),
		{
			permissions: {
				allow: ["alice", "bob"],
				other: true,
			},
		},
	);
});

test("normalizes BOM with CRLF line endings and reports nested flow bracket errors", () => {
	assert.deepEqual(parseYamlSubset("\uFEFF---\r\na: 1\r\nb: [x, y]\r\n...\r\n"), {
		a: 1,
		b: ["x", "y"],
	});
	assert.throws(() => parseYamlSubset("allow: [[a]\n"), /Unclosed flow sequence \(line 1\)/);
	assert.throws(() => parseYamlSubset("allow: [a]]\n"), /Unexpected ']' \(line 1\)/);
});
