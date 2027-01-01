import { test } from "node:test";
import assert from "node:assert/strict";
import {
	extractChangedFiles,
	isSafeRepositoryPath,
	isValidReviewLocation,
	parseDiff,
	truncateDiff,
} from "../src/diff.ts";

const SAMPLE_DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 line1
-old line2
+new line2
+extra line3
 line4
@@ -10,2 +11,2 @@
 ctx10
-old11
+new11
diff --git a/deleted.txt b/deleted.txt
deleted file mode 100644
--- a/deleted.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-one
-two
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+hello
+world
`;

test("parses changed files and valid line numbers", () => {
	const index = parseDiff(SAMPLE_DIFF);
	assert.equal(index.files.size, 3);
	assert.equal(index.additions, 5);
	assert.equal(index.deletions, 4);

	assert.equal(isValidReviewLocation(index, "src/a.ts", 1, "RIGHT"), true);
	assert.equal(isValidReviewLocation(index, "src/a.ts", 3, "RIGHT"), true);
	assert.equal(isValidReviewLocation(index, "src/a.ts", 4, "RIGHT"), true);
	assert.equal(isValidReviewLocation(index, "src/a.ts", 2, "LEFT"), true);
	assert.equal(isValidReviewLocation(index, "src/a.ts", 4, "LEFT"), false);
	assert.equal(isValidReviewLocation(index, "src/a.ts", 11, "LEFT"), true);
	assert.equal(isValidReviewLocation(index, "src/a.ts", 11, "RIGHT"), true);
	assert.equal(isValidReviewLocation(index, "src/a.ts", 13, "RIGHT"), false);

	assert.equal(isValidReviewLocation(index, "deleted.txt", 2, "LEFT"), true);
	assert.equal(isValidReviewLocation(index, "deleted.txt", 2, "RIGHT"), false);
	assert.equal(isValidReviewLocation(index, "new.txt", 2, "RIGHT"), true);
	assert.equal(isValidReviewLocation(index, "new.txt", 3, "RIGHT"), false);
	assert.equal(isValidReviewLocation(index, "missing.ts", 1, "RIGHT"), false);
});

test("supports single-line hunk headers", () => {
	const index = parseDiff(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1 +1 @@
-old
+new
`);
	assert.equal(isValidReviewLocation(index, "a.txt", 1, "RIGHT"), true);
	assert.equal(isValidReviewLocation(index, "a.txt", 1, "LEFT"), true);
});

test("rejects unsafe repository paths", () => {
	assert.equal(isSafeRepositoryPath("src/a.ts"), true);
	assert.equal(isSafeRepositoryPath("a/b/../c"), false);
	assert.equal(isSafeRepositoryPath("/etc/passwd"), false);
	assert.equal(isSafeRepositoryPath("a//b"), false);
	assert.equal(isSafeRepositoryPath("a/./b"), false);
	assert.equal(isSafeRepositoryPath("a\\b"), false);
	assert.equal(isSafeRepositoryPath(""), false);
});

test("truncates a diff at a line boundary", () => {
	const diff = "line-one\nline-two\nline-three\n";
	const result = truncateDiff(diff, 15);
	assert.equal(result.truncated, true);
	assert.equal(result.text, "line-one");
	const unchanged = truncateDiff("short\n", 100);
	assert.equal(unchanged.truncated, false);
	assert.equal(unchanged.text, "short\n");
});

test("extracts per-file metadata (status, additions, deletions) including renames, copies, binary, and empty files", () => {
	const sampleIndex = parseDiff(SAMPLE_DIFF);
	assert.deepEqual(extractChangedFiles(sampleIndex), [
		{ filename: "src/a.ts", status: "modified", additions: 3, deletions: 2 },
		{ filename: "deleted.txt", status: "removed", additions: 0, deletions: 2 },
		{ filename: "new.txt", status: "added", additions: 2, deletions: 0 },
	]);
	assert.deepEqual(extractChangedFiles(sampleIndex, 2), [
		{ filename: "src/a.ts", status: "modified", additions: 3, deletions: 2 },
		{ filename: "deleted.txt", status: "removed", additions: 0, deletions: 2 },
	]);

	const edgeDiff = [
		"diff --git a/old-name.ts b/new-name.ts",
		"similarity index 100%",
		"rename from old-name.ts",
		"rename to new-name.ts",
		"diff --git a/renamed-edit.ts b/renamed-edited.ts",
		"similarity index 80%",
		"rename from renamed-edit.ts",
		"rename to renamed-edited.ts",
		"--- a/renamed-edit.ts",
		"+++ b/renamed-edited.ts",
		"@@ -1,2 +1,2 @@",
		" keep",
		"-old",
		"+new",
		"diff --git a/src.ts b/copied.ts",
		"similarity index 100%",
		"copy from src.ts",
		"copy to copied.ts",
		"diff --git a/empty.txt b/empty.txt",
		"new file mode 100644",
		"index 0000000..e69de29",
		"diff --git a/logo.png b/logo.png",
		"new file mode 100644",
		"index 0000000..1234567",
		"Binary files /dev/null and b/logo.png differ",
		"",
	].join("\n");

	const edgeIndex = parseDiff(edgeDiff);
	assert.deepEqual(extractChangedFiles(edgeIndex), [
		{ filename: "new-name.ts", status: "renamed", additions: 0, deletions: 0 },
		{ filename: "renamed-edited.ts", status: "renamed", additions: 1, deletions: 1 },
		{ filename: "copied.ts", status: "copied", additions: 0, deletions: 0 },
		{ filename: "empty.txt", status: "added", additions: 0, deletions: 0 },
		{ filename: "logo.png", status: "added", additions: 0, deletions: 0 },
	]);
});

test("handles CRLF endings and trailing CR at EOF identically to LF", () => {
	const lfIndex = parseDiff(SAMPLE_DIFF);
	const crlfDiff = SAMPLE_DIFF.replace(/\n/g, "\r\n");
	const crlfIndex = parseDiff(crlfDiff);

	assert.equal(crlfIndex.additions, lfIndex.additions);
	assert.equal(crlfIndex.deletions, lfIndex.deletions);
	assert.deepEqual(extractChangedFiles(crlfIndex), extractChangedFiles(lfIndex));
	for (const [path, file] of lfIndex.files) {
		const crlfFile = crlfIndex.files.get(path);
		assert.ok(crlfFile, `expected file ${path}`);
		assert.deepEqual([...crlfFile.leftLines], [...file.leftLines]);
		assert.deepEqual([...crlfFile.rightLines], [...file.rightLines]);
	}

	const eofCrDiff = "diff --git a/cr.txt b/cr.txt\r\n--- a/cr.txt\r\n+++ b/cr.txt\r\n@@ -1,1 +1,1 @@\r\n-old\r\n+new\r";
	const eofCrIndex = parseDiff(eofCrDiff);
	assert.equal(eofCrIndex.additions, 1);
	assert.equal(eofCrIndex.deletions, 1);
	assert.equal(isValidReviewLocation(eofCrIndex, "cr.txt", 1, "LEFT"), true);
	assert.equal(isValidReviewLocation(eofCrIndex, "cr.txt", 1, "RIGHT"), true);
});

test("preserves --- and +++ header fallthrough in hunks while keeping bare --- / +++ as diff lines", () => {
	const bareMarkerDiff = [
		"diff --git a/doc.md b/doc.md",
		"--- a/doc.md",
		"+++ b/doc.md",
		"@@ -1,2 +1,2 @@",
		"---",
		"+++",
		" tail",
	].join("\n");
	const bareIndex = parseDiff(bareMarkerDiff);
	assert.equal(bareIndex.deletions, 1);
	assert.equal(bareIndex.additions, 1);
	assert.equal(isValidReviewLocation(bareIndex, "doc.md", 1, "LEFT"), true);
	assert.equal(isValidReviewLocation(bareIndex, "doc.md", 1, "RIGHT"), true);
	assert.equal(isValidReviewLocation(bareIndex, "doc.md", 2, "LEFT"), true);
	assert.equal(isValidReviewLocation(bareIndex, "doc.md", 2, "RIGHT"), true);

	const dashHeaderInHunkDiff = [
		"diff --git a/first.txt b/first.txt",
		"--- a/first.txt",
		"+++ b/first.txt",
		"@@ -1,3 +1,3 @@",
		" keep",
		"--- divider",
		"+ignored-after-dash-header",
	].join("\n");
	const dashIndex = parseDiff(dashHeaderInHunkDiff);
	assert.equal(isValidReviewLocation(dashIndex, "first.txt", 1, "RIGHT"), true);
	assert.equal(isValidReviewLocation(dashIndex, "first.txt", 2, "RIGHT"), false);
	assert.equal(dashIndex.additions, 0);
	assert.equal(dashIndex.deletions, 0);

	const headerFallthroughDiff = [
		"diff --git a/first.txt b/first.txt",
		"--- a/first.txt",
		"+++ b/first.txt",
		"@@ -1,3 +1,3 @@",
		" keep",
		"--- a/second.txt",
		"+++ b/second.txt",
		"@@ -5,1 +5,1 @@",
		"-old",
		"+new",
	].join("\n");
	const fallthroughIndex = parseDiff(headerFallthroughDiff);
	assert.equal(fallthroughIndex.files.has("first.txt"), false);
	assert.equal(isValidReviewLocation(fallthroughIndex, "second.txt", 5, "LEFT"), true);
	assert.equal(isValidReviewLocation(fallthroughIndex, "second.txt", 5, "RIGHT"), true);

	const plusFallthroughDiff = [
		"diff --git a/fallback.txt b/fallback.txt",
		"@@ -1,3 +1,3 @@",
		" keep",
		"+++ b/resolved.txt",
		"@@ -2,1 +2,1 @@",
		"-old",
		"+new",
	].join("\n");
	const plusFallthroughIndex = parseDiff(plusFallthroughDiff);
	assert.equal(plusFallthroughIndex.files.has("fallback.txt"), false);
	assert.equal(plusFallthroughIndex.files.has("resolved.txt"), true);
	assert.equal(isValidReviewLocation(plusFallthroughIndex, "resolved.txt", 2, "LEFT"), true);
	assert.equal(isValidReviewLocation(plusFallthroughIndex, "resolved.txt", 2, "RIGHT"), true);
	assert.equal(isValidReviewLocation(plusFallthroughIndex, "resolved.txt", 1, "RIGHT"), false);
	assert.deepEqual(extractChangedFiles(plusFallthroughIndex), [
		{ filename: "resolved.txt", status: "modified", additions: 1, deletions: 1 },
	]);
});

test("handles \\ No newline markers, empty context lines, and early hunk exit", () => {
	const diff = [
		"diff --git a/eof.txt b/eof.txt",
		"--- a/eof.txt",
		"+++ b/eof.txt",
		"@@ -1,3 +1,3 @@",
		"-old1",
		"\\ No newline at end of file",
		"",
		"+new2",
		"\\ No newline at end of file",
		" tail",
		"diff --git a/early.txt b/early.txt",
		"--- a/early.txt",
		"+++ b/early.txt",
		"@@ -1,3 +1,3 @@",
		"+added",
		"@not-a-hunk-header",
		"+ignored-after-exit",
	].join("\n");
	const index = parseDiff(diff);
	assert.equal(isValidReviewLocation(index, "eof.txt", 1, "LEFT"), true);
	assert.equal(isValidReviewLocation(index, "eof.txt", 2, "LEFT"), true);
	assert.equal(isValidReviewLocation(index, "eof.txt", 1, "RIGHT"), true);
	assert.equal(isValidReviewLocation(index, "eof.txt", 2, "RIGHT"), true);
	assert.equal(isValidReviewLocation(index, "eof.txt", 3, "LEFT"), true);
	assert.equal(isValidReviewLocation(index, "eof.txt", 3, "RIGHT"), true);
	assert.equal(index.files.get("early.txt")?.additions, 1);
	assert.equal(isValidReviewLocation(index, "early.txt", 1, "RIGHT"), true);
	assert.equal(isValidReviewLocation(index, "early.txt", 2, "RIGHT"), false);
});

test("truncates multi-byte UTF-8 safely without splitting characters and handles non-positive or NaN maxBytes", () => {
	assert.deepEqual(truncateDiff("", 0), { text: "", truncated: false });
	assert.deepEqual(truncateDiff("abc", 0), { text: "", truncated: true });
	assert.deepEqual(truncateDiff("abc", -10), { text: "", truncated: true });
	assert.deepEqual(truncateDiff("", -1), { text: "", truncated: true });
	assert.deepEqual(truncateDiff("abc", Number.NaN), { text: "", truncated: true });
	assert.deepEqual(truncateDiff("", Number.NaN), { text: "", truncated: false });
	assert.deepEqual(truncateDiff("abc", Number.POSITIVE_INFINITY), { text: "abc", truncated: false });

	// 4-byte emoji (😀) and 3-byte CJK (漢) without newlines
	const emojiDiff = "abc😀def";
	const cutMidEmoji = truncateDiff(emojiDiff, 5);
	assert.equal(cutMidEmoji.truncated, true);
	assert.equal(cutMidEmoji.text, "abc");
	assert.equal(cutMidEmoji.text.includes("\uFFFD"), false);
	assert.ok(Buffer.byteLength(cutMidEmoji.text, "utf8") <= 5);

	const cjkDiff = "漢漢字";
	const cutMidCjk = truncateDiff(cjkDiff, 5);
	assert.equal(cutMidCjk.truncated, true);
	assert.equal(cutMidCjk.text, "漢");
	assert.ok(Buffer.byteLength(cutMidCjk.text, "utf8") <= 5);

	// Exact fit for multi-byte string where diff.length <= maxBytes < diff.length * 3
	assert.deepEqual(truncateDiff("漢漢", 6), { text: "漢漢", truncated: false });
	assert.deepEqual(truncateDiff("漢漢", 5), { text: "漢", truncated: true });

	// Newline boundary before multi-byte character
	const multilineEmoji = "line1\n😀line2\n";
	assert.deepEqual(truncateDiff(multilineEmoji, 8), { text: "line1", truncated: true });

	// Too small for first multi-byte char
	assert.deepEqual(truncateDiff("😀", 2), { text: "", truncated: true });
});

test("parses and truncates a 5 MiB diff accurately and within budget", () => {
	const targetBytes = 5 * 1024 * 1024;
	const parts: string[] = [];
	let size = 0;
	let fileIdx = 0;
	while (size < targetBytes) {
		const header = `diff --git a/src/f_${fileIdx}.ts b/src/f_${fileIdx}.ts\nindex 1111111..2222222 100644\n--- a/src/f_${fileIdx}.ts\n+++ b/src/f_${fileIdx}.ts\n@@ -1,40 +1,40 @@\n`;
		parts.push(header);
		size += header.length;
		for (let i = 0; i < 20; i++) {
			const chunk = ` const ctx_${i} = "context line ${i}";\n-const old_${i} = "removed line ${i}";\n+const next_${i} = "added line ${i}";\n`;
			parts.push(chunk);
			size += chunk.length;
		}
		fileIdx += 1;
	}
	const largeDiff = parts.join("");

	const parseStart = performance.now();
	const index = parseDiff(largeDiff);
	const parseMs = performance.now() - parseStart;

	assert.equal(index.files.size, fileIdx);
	assert.equal(index.additions, fileIdx * 20);
	assert.equal(index.deletions, fileIdx * 20);
	assert.equal(isValidReviewLocation(index, "src/f_0.ts", 2, "RIGHT"), true);
	assert.equal(isValidReviewLocation(index, `src/f_${fileIdx - 1}.ts`, 40, "LEFT"), true);
	assert.ok(parseMs < 5000, `parseDiff took unexpectedly long: ${parseMs.toFixed(1)}ms`);

	const maxBytes = 512 * 1024;
	const truncateStart = performance.now();
	const truncated = truncateDiff(largeDiff, maxBytes);
	const truncateMs = performance.now() - truncateStart;

	assert.equal(truncated.truncated, true);
	assert.ok(Buffer.byteLength(truncated.text, "utf8") <= maxBytes);
	assert.ok(largeDiff.startsWith(`${truncated.text}\n`));
	assert.ok(truncateMs < 2000, `truncateDiff took unexpectedly long: ${truncateMs.toFixed(1)}ms`);
});
