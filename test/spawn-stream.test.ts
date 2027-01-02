import { test } from "node:test";
import assert from "node:assert/strict";
import { isCleanStreamExit, runSpawnDelimitedStream, runSpawnStream } from "../src/spawn-stream.ts";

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

test("runSpawnStream streams stderr via onStderrChunk in arrival order with optional cwd/env", async () => {
	const received: string[] = [];
	const script = `
		process.stdout.write("out-1\\n");
		setTimeout(() => {
			process.stderr.write("err-2\\n");
			setTimeout(() => {
				process.stdout.write("out-3\\n");
				setTimeout(() => {
					process.stderr.write("err-4\\n");
				}, 25);
			}, 25);
		}, 25);
	`;
	const res = await runSpawnStream({
		command: process.execPath,
		args: ["-e", script],
		timeoutMs: 5_000,
		maxStderrBytes: 0,
		sigkillGraceMs: 500,
		onStdoutChunk: (chunk) => received.push(chunk.toString("utf8")),
		onStderrChunk: (chunk) => received.push(chunk.toString("utf8")),
	});

	assert.equal(isCleanStreamExit(res), true);
	assert.equal(res.stderr, "");
	assert.equal(received.join(""), "out-1\nerr-2\nout-3\nerr-4\n");
});

test("runSpawnStream honors early stop and captures callback errors from onStderrChunk", async () => {
	const seen: string[] = [];
	const stopRes = await runSpawnStream({
		command: process.execPath,
		args: [
			"-e",
			`
				process.stderr.on("error", () => process.exit(0));
				process.stderr.write("first");
				setTimeout(() => {
					process.stderr.write("second");
				}, 500);
				setTimeout(() => {}, 5000);
			`,
		],
		timeoutMs: 5_000,
		maxStderrBytes: 4 * 1024,
		sigkillGraceMs: 500,
		onStdoutChunk: () => {},
		onStderrChunk: (chunk, stop) => {
			seen.push(chunk.toString("utf8"));
			stop();
		},
	});

	assert.equal(stopRes.stoppedEarly, true);
	assert.equal(stopRes.hasCallbackError, false);
	assert.equal(stopRes.stderr, "");
	assert.deepEqual(seen, ["first"]);

	const boom = new Error("stderr callback failed");
	const errRes = await runSpawnStream({
		command: process.execPath,
		args: ["-e", `process.stderr.write("trigger"); setTimeout(() => {}, 5000);`],
		timeoutMs: 5_000,
		maxStderrBytes: 4 * 1024,
		sigkillGraceMs: 500,
		onStdoutChunk: () => {},
		onStderrChunk: () => {
			throw boom;
		},
	});

	assert.equal(errRes.stoppedEarly, true);
	assert.equal(errRes.hasCallbackError, true);
	assert.equal(errRes.callbackError, boom);
});

test("runSpawnStream terminates immediately on a pre-aborted AbortSignal", async () => {
	const controller = new AbortController();
	controller.abort();
	const received: string[] = [];
	const startedAt = Date.now();
	const res = await runSpawnStream({
		command: process.execPath,
		args: ["-e", `setTimeout(() => { process.stdout.write("late"); }, 10000);`],
		signal: controller.signal,
		timeoutMs: 10_000,
		maxStderrBytes: 1024,
		sigkillGraceMs: 500,
		onStdoutChunk: (chunk) => received.push(chunk.toString("utf8")),
		onStderrChunk: (chunk) => received.push(chunk.toString("utf8")),
	});

	assert.equal(res.aborted, true);
	assert.equal(res.timedOut, false);
	assert.equal(res.spawnError, null);
	assert.deepEqual(received, []);
	assert.ok(Date.now() - startedAt < 3_000);
});

test("runSpawnStream clears SIGKILL fallback timer once child exits after SIGTERM", async () => {
	const originalSetTimeout = globalThis.setTimeout;
	const originalClearTimeout = globalThis.clearTimeout;
	const activeTimers = new Map<ReturnType<typeof setTimeout>, number | undefined>();
	const createdFallbackTimers: ReturnType<typeof setTimeout>[] = [];
	const clearedTimers = new Set<ReturnType<typeof setTimeout>>();
	const fallbackGraceMs = 45_000;

	globalThis.setTimeout = Object.assign(
		(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
			const handle = originalSetTimeout(callback, ms, ...args);
			activeTimers.set(handle, ms);
			if (ms === fallbackGraceMs) {
				createdFallbackTimers.push(handle);
			}
			return handle;
		},
		{ __promisify__: originalSetTimeout.__promisify__ },
	) as typeof setTimeout;

	globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
		if (handle !== undefined) {
			activeTimers.delete(handle);
			clearedTimers.add(handle);
		}
		return originalClearTimeout(handle);
	}) as typeof clearTimeout;

	try {
		const controller = new AbortController();
		const res = await runSpawnStream({
			command: process.execPath,
			args: [
				"-e",
				`
					process.on("SIGTERM", () => process.exit(0));
					process.stdout.write("ready");
					setTimeout(() => {}, 10000);
				`,
			],
			signal: controller.signal,
			timeoutMs: 60_000,
			maxStderrBytes: 1024,
			sigkillGraceMs: fallbackGraceMs,
			onStdoutChunk: (chunk) => {
				if (chunk.toString("utf8").includes("ready")) {
					controller.abort();
				}
			},
		});

		assert.equal(res.aborted, true);
		assert.equal(res.timedOut, false);
		assert.equal(res.code, 0);
		assert.equal(createdFallbackTimers.length, 1);
		assert.equal(clearedTimers.has(createdFallbackTimers[0]!), true);
		assert.equal(activeTimers.has(createdFallbackTimers[0]!), false);
	} finally {
		globalThis.setTimeout = originalSetTimeout;
		globalThis.clearTimeout = originalClearTimeout;
	}
});
