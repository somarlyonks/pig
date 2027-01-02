import { test } from "node:test";
import assert from "node:assert/strict";
import { AhoCorasickAutomaton, type ScanCursor } from "../src/secrets/automaton.ts";

function createCursor(): ScanCursor {
	return { state: 0, bestStart: -1, bestEnd: -1, held: "" };
}

test("AhoCorasickAutomaton.build returns null for empty or empty-string inputs", () => {
	assert.equal(AhoCorasickAutomaton.build([]), null);
	assert.equal(AhoCorasickAutomaton.build(["", ""]), null);
});

test("AhoCorasickAutomaton enforces leftmost-longest tie-breaking and tail rescanning", () => {
	const overlap = AhoCorasickAutomaton.build(["abcd", "cdef"])!;
	assert.equal(overlap.mask("xxabcdefyy"), "xx[secret]efyy");

	// Earlier start beats earlier end ("bcde" ends at 5, "abcdef" starts at 0 and ends at 6).
	const earlierStart = AhoCorasickAutomaton.build(["bcde", "abcdef"])!;
	assert.equal(earlierStart.mask("abcdef"), "[secret]");
	assert.equal(earlierStart.mask("abcdeX"), "a[secret]X");
	assert.equal(earlierStart.mask("abcde"), "a[secret]");

	// Prefix-nested: longest match at same start wins; fallback rescans trailing text for another match.
	const nestedWithTail = AhoCorasickAutomaton.build(["abcd", "abcdef", "ef"])!;
	assert.equal(nestedWithTail.mask("abcdef"), "[secret]");
	assert.equal(nestedWithTail.mask("abcdeX"), "[secret]eX");
	assert.equal(nestedWithTail.mask("abcde"), "[secret]e");
	assert.equal(nestedWithTail.mask("abcdXef"), "[secret]X[secret]");

	// Fallback at EOF where a secondary secret starts inside the unextended prefix tail.
	const fallbackTail = AhoCorasickAutomaton.build(["abcd", "abcdefg", "ef"])!;
	assert.equal(fallbackTail.mask("abcdef"), "[secret][secret]");
});

test("AhoCorasickAutomaton.scanChunk rebases cursor coordinates across held tails", () => {
	const automaton = AhoCorasickAutomaton.build(["abcd", "abcdefgh"])!;
	const cursor = createCursor();

	// Chunk ends mid-match with an extendable prefix: "xx" is safe, "abcdef" is held,
	// and bestStart/bestEnd for "abcd" ([2, 6) in chunk) rebase to [0, 4) relative to held.
	const out1 = automaton.scanChunk("xxabcdef", 0, cursor);
	assert.equal(out1, "xx");
	assert.equal(cursor.held, "abcdef");
	assert.equal(cursor.bestStart, 0);
	assert.equal(cursor.bestEnd, 4);
	assert.ok(cursor.state > 0);

	// Next chunk completes "abcdefgh": emits [secret] and resets cursor when keep === 0.
	const text2 = cursor.held + "gh!";
	const out2 = automaton.scanChunk(text2, cursor.held.length, cursor);
	assert.equal(out2, "[secret]!");
	assert.equal(cursor.held, "");
	assert.equal(cursor.state, 0);
	assert.equal(cursor.bestStart, -1);
	assert.equal(cursor.bestEnd, -1);

	// Entire chunk held (safeEnd === 0): returns "" and preserves unshifted coordinates.
	const cursor2 = createCursor();
	const out3 = automaton.scanChunk("abcde", 0, cursor2);
	assert.equal(out3, "");
	assert.equal(cursor2.held, "abcde");
	assert.equal(cursor2.bestStart, 0);
	assert.equal(cursor2.bestEnd, 4);

	// Mismatch on next chunk finalizes "abcd", emits trailing "eZ", and clears cursor.
	const text4 = cursor2.held + "Z";
	const out4 = automaton.scanChunk(text4, cursor2.held.length, cursor2);
	assert.equal(out4, "[secret]eZ");
	assert.equal(cursor2.held, "");
	assert.equal(cursor2.state, 0);
	assert.equal(cursor2.bestStart, -1);
	assert.equal(cursor2.bestEnd, -1);
});

test("AhoCorasickAutomaton handles non-ASCII root, multi-edge, failure-link, and surrogate transitions", () => {
	// Single-edge non-ASCII root with failure link back into itself ("αβαβγ" after "αβ").
	const singleRoot = AhoCorasickAutomaton.build(["αβαβγ"])!;
	assert.equal(singleRoot.mask("αβαβαβγ!"), "αβ[secret]!");

	// Multi-edge non-ASCII root + mixed ASCII/Unicode + surrogate pair (emoji) secrets.
	const multi = AhoCorasickAutomaton.build(["κλμν", "λμνξ", "🔑secret🔐"])!;
	assert.equal(multi.mask("pre-κλμνξ-mid-🔑secret🔐-end"), "pre-[secret]ξ-mid-[secret]-end");
	assert.equal(multi.mask("pre-λμνξ-end"), "pre-[secret]-end");

	// Stream single UTF-16 code units across non-ASCII and surrogate pair boundaries.
	const input = "a🔑secret🔐bκλμνcλμνξd";
	const expected = "a[secret]b[secret]c[secret]d";
	const cursor = createCursor();
	let streamed = "";
	for (let i = 0; i < input.length; i += 1) {
		const text = cursor.held + input[i]!;
		streamed += automatonScan(multi, text, cursor.held.length, cursor);
	}
	if (cursor.held.length > 0) {
		streamed += multi.mask(cursor.held);
	}
	assert.equal(streamed, expected);
});

function automatonScan(
	automaton: AhoCorasickAutomaton,
	text: string,
	startIndex: number,
	cursor: ScanCursor,
): string {
	return automaton.scanChunk(text, startIndex, cursor);
}
