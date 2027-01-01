import { test } from "node:test";
import assert from "node:assert/strict";
import { isCleanStreamExit, runSpawnDelimitedStream } from "../src/spawn-stream.ts";

function runNodeScript(
	script: string,
	options: {
		delimiter: string;
		trimCarriageReturn?: boolean;
		onRecord: (record: string, stop: () => void) => void;
	},
) {
	return runSpawnDelimitedStream({
		command: process.execPath,
		args: ["-e", script],
		cwd: process.cwd(),
		env: process.env,
		timeoutMs: 5_000,
		maxStderrBytes: 4 * 1024,
		sigkillGraceMs: 500,
		delimiter: options.delimiter,
		trimCarriageReturn: options.trimCarriageReturn,
		onRecord: options.onRecord,
	});
}

test("runSpawnDelimitedStream decodes split multi-byte UTF-8 chunks and flushes trailing record", async () => {
	const records: string[] = [];
	const script = `
		const first = Buffer.from("alpha-🚀-one\\n", "utf8");
		const splitAt = first.indexOf(0xf0) + 2;
		process.stdout.write(first.subarray(0, splitAt));
		setImmediate(() => {
			process.stdout.write(first.subarray(splitAt));
			const tail = Buffer.from("beta-🧪-trailing", "utf8");
			const tailSplit = tail.indexOf(0xf0) + 1;
			process.stdout.write(tail.subarray(0, tailSplit));
			setImmediate(() => {
				process.stdout.end(tail.subarray(tailSplit));
			});
		});
	`;
	const res = await runNodeScript(script, {
		delimiter: "\n",
		onRecord: (record) => records.push(record),
	});

	assert.equal(isCleanStreamExit(res), true);
	assert.deepEqual(records, ["alpha-🚀-one", "beta-🧪-trailing"]);
});

test("runSpawnDelimitedStream handles CRLF lines including split CR/LF and trailing CR", async () => {
	const records: string[] = [];
	const script = `
		process.stdout.write("first\\r");
		setImmediate(() => {
			process.stdout.write("\\nsecond\\r\\n\\r\\nthird\\r");
			process.stdout.end();
		});
	`;
	const res = await runNodeScript(script, {
		delimiter: "\n",
		trimCarriageReturn: true,
		onRecord: (record) => records.push(record),
	});

	assert.equal(isCleanStreamExit(res), true);
	assert.deepEqual(records, ["first", "second", "", "third"]);
});

test("runSpawnDelimitedStream splits NUL-delimited records without trimming CR", async () => {
	const records: string[] = [];
	const script = `
		process.stdout.write("src/a.ts\\0src/b\\r.ts\\0src/trailing.ts");
		process.stdout.end();
	`;
	const res = await runNodeScript(script, {
		delimiter: "\0",
		onRecord: (record) => records.push(record),
	});

	assert.equal(isCleanStreamExit(res), true);
	assert.deepEqual(records, ["src/a.ts", "src/b\r.ts", "src/trailing.ts"]);
});

test("runSpawnDelimitedStream honors early stop within a chunk and skips trailing flush", async () => {
	const records: string[] = [];
	const script = `
		process.stdout.on("error", () => process.exit(0));
		process.stdout.write("line-1\\nline-2\\nline-3\\nline-4");
		setTimeout(() => {}, 5000);
	`;
	const res = await runNodeScript(script, {
		delimiter: "\n",
		trimCarriageReturn: true,
		onRecord: (record, stop) => {
			records.push(record);
			if (records.length >= 2) stop();
		},
	});

	assert.equal(res.stoppedEarly, true);
	assert.equal(isCleanStreamExit(res), false);
	assert.deepEqual(records, ["line-1", "line-2"]);
});

test("runSpawnDelimitedStream does not flush trailing incomplete record on non-zero exit", async () => {
	const records: string[] = [];
	const script = `
		process.stdout.write("complete\\nincomplete");
		process.exit(1);
	`;
	const res = await runNodeScript(script, {
		delimiter: "\n",
		onRecord: (record) => records.push(record),
	});

	assert.equal(res.code, 1);
	assert.equal(isCleanStreamExit(res), false);
	assert.deepEqual(records, ["complete"]);
});
