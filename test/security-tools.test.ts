import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { performance } from "node:perf_hooks";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
	SECRET_MASK,
	SecretMasker,
	collectSecretsFromEnv,
} from "../src/secrets.ts";
import {
	buildFdArgs,
	compileGlobMatcher,
	findRepositoryFiles,
	grepRepository,
} from "../src/search.ts";
import { runGit } from "../src/git.ts";
import { generateIntentReply, resolveIntent } from "../src/agent/intent.ts";
import {
	createFindTool,
	createReviewTools,
	createWorkTools,
	isAllowedReviewWritePath,
} from "../src/durable/tools.ts";
import {
	isPathInsideCheckout,
	isSafeReviewWriteTarget,
	isWithinRoot,
	readCheckoutTextFile,
	removeCheckoutPath,
	writeCheckoutFile,
} from "../src/checkout-path.ts";

const execFileAsync = promisify(execFile);

test("SecretMasker collects env secrets, masks values, and masks secrets split across stream chunks", () => {
	const collected = collectSecretsFromEnv({
		PIG_RUNNER_TOKEN: "runner-secret-token-987654",
		DEEPSEEK_API_KEY: "sk-deepseek-live-abcdef1234",
		PIG_APP_ID: "1234567890",
		PIG_RUNNER_URL: "https://runner.example.com",
		PIG_APP_SLUG: "pig-github-app",
	});
	assert.ok(collected.includes("runner-secret-token-987654"));
	assert.ok(collected.includes("sk-deepseek-live-abcdef1234"));
	assert.ok(!collected.includes("1234567890"));
	assert.ok(!collected.includes("https://runner.example.com"));

	const masker = new SecretMasker(collected);
	assert.equal(
		masker.mask("Authorization: Bearer runner-secret-token-987654 ok"),
		`Authorization: Bearer ${SECRET_MASK} ok`,
	);

	// Image data blocks are left untouched while text blocks are masked.
	const masked = masker.maskValue([
		{ type: "text", text: "leaked sk-deepseek-live-abcdef1234" },
		{ type: "image", data: "sk-deepseek-live-abcdef1234", mimeType: "image/png" },
	]);
	assert.equal(masked[0]?.text, `leaked ${SECRET_MASK}`);
	assert.equal((masked[1] as { data?: string }).data, "sk-deepseek-live-abcdef1234");

	// Streaming secret split across chunk boundaries is masked.
	const stream = masker.stream();
	const out1 = stream.write("token=runner-sec");
	const out2 = stream.write("ret-token-987654!\n");
	const out3 = stream.flush();
	assert.equal(out1 + out2 + out3, `token=${SECRET_MASK}!\n`);
});

function streamAllSplits(masker: SecretMasker, input: string, expected: string): void {
	assert.equal(masker.mask(input), expected, `mask() mismatch for ${JSON.stringify(input)}`);

	// Two-chunk split at every single character boundary.
	for (let cut = 0; cut <= input.length; cut += 1) {
		const stream = masker.stream();
		const actual = stream.write(input.slice(0, cut)) + stream.write(input.slice(cut)) + stream.flush();
		assert.equal(actual, expected, `2-chunk split at ${cut} failed for ${JSON.stringify(input)}`);
	}

	// Single-character streaming across the entire input.
	const single = masker.stream();
	let singleOut = "";
	for (let i = 0; i < input.length; i += 1) {
		singleOut += single.write(input[i]!);
	}
	singleOut += single.flush();
	assert.equal(singleOut, expected, `1-char stream failed for ${JSON.stringify(input)}`);
}

test("SecretMasker preserves leftmost-longest semantics across overlapping, prefix-nested, Unicode, and split secrets", () => {
	// Overlapping secrets: leftmost match wins.
	const overlap = new SecretMasker(["abcdefgh", "efghijkl"]);
	streamAllSplits(overlap, "prefix-abcdefghijkl-suffix", `prefix-${SECRET_MASK}ijkl-suffix`);

	// Earlier start beats earlier end (bcdefghi ends at 9, abcdefghij starts at 0 and ends at 10).
	const earlierStart = new SecretMasker(["bcdefghi", "abcdefghij"]);
	streamAllSplits(earlierStart, "XXXabcdefghijYYY", `XXX${SECRET_MASK}YYY`);
	streamAllSplits(earlierStart, "XXXabcdefghiZZZ", `XXXa${SECRET_MASK}ZZZ`);
	streamAllSplits(earlierStart, "XXXabcdefghi", `XXXa${SECRET_MASK}`);

	// Prefix-nested secrets: longest match at same start wins, and fallback preserves trailing text.
	const nested = new SecretMasker(["abcd1234", "abcd1234efgh", "1234efghijkl"]);
	streamAllSplits(nested, "abcd1234efgh", SECRET_MASK);
	streamAllSplits(nested, "abcd1234efXX", `${SECRET_MASK}efXX`);
	streamAllSplits(nested, "abcd1234ef", `${SECRET_MASK}ef`);
	streamAllSplits(nested, "abcd1234efghijkl", `${SECRET_MASK}ijkl`);
	streamAllSplits(nested, "00abcd1234efZZ1234efghijkl99", `00${SECRET_MASK}efZZ${SECRET_MASK}99`);

	// Non-ASCII / Unicode secrets split across chunk boundaries (both multi-edge and single-edge root).
	const unicode = new SecretMasker(["tok-αβγδ-9876", "κλμν-secret-42"]);
	streamAllSplits(unicode, "auth=tok-αβγδ-9876 & κλμν-secret-42!", `auth=${SECRET_MASK} & ${SECRET_MASK}!`);
	const singleUnicode = new SecretMasker(["κλμν-secret-42"]);
	streamAllSplits(
		singleUnicode,
		"xxκλμν-secret-42yyκλμν-κλμν-secret-42zz",
		`xx${SECRET_MASK}yyκλμν-${SECRET_MASK}zz`,
	);

	// Depth-1 ASCII prefix failing directly onto the starting char of another secret across chunk boundaries.
	const depth1Fallback = new SecretMasker(["a1234567", "a9999999", "b9876543", "κλμν-secret-42"]);
	streamAllSplits(depth1Fallback, "ab9876543", `a${SECRET_MASK}`);
	streamAllSplits(depth1Fallback, "xxab9876543yy", `xxa${SECRET_MASK}yy`);
	streamAllSplits(depth1Fallback, "aabb9876543aa1234567", `aab${SECRET_MASK}a${SECRET_MASK}`);
	streamAllSplits(depth1Fallback, "xxaκλμν-secret-42yy", `xxa${SECRET_MASK}yy`);
});

function buildSynthetic4096BitPem(): string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	const lines: string[] = ["-----BEGIN RSA PRIVATE KEY-----"];
	// 50 base64 lines of 64 chars + 44-char final line matches a ~3,311-char 4096-bit PEM key.
	for (let row = 0; row < 50; row += 1) {
		let line = "";
		for (let col = 0; col < 64; col += 1) {
			line += alphabet[(row * 31 + col * 17 + (row ^ col)) % alphabet.length]!;
		}
		lines.push(line);
	}
	lines.push("MIIJKAIBAAKCAgEA0123456789+/ABCDEFGHIJKLMNOP==");
	lines.push("-----END RSA PRIVATE KEY-----");
	return lines.join("\n");
}

test("SecretMasker masks multiline PEM keys and base64 lines across arbitrary stream splits", () => {
	const pem = buildSynthetic4096BitPem();
	const collected = collectSecretsFromEnv({ GITHUB_PRIVATE_KEY: pem });
	const masker = new SecretMasker(collected);

	// Full PEM key masked as a single SECRET_MASK both in mask() and streamed across varied boundaries.
	const wrapped = `before\n${pem}\nafter\n`;
	const expectedFull = `before\n${SECRET_MASK}\nafter\n`;
	assert.equal(masker.mask(wrapped), expectedFull);

	for (const chunkSize of [17, 64, 131, 509, 2048]) {
		const stream = masker.stream();
		let out = "";
		for (let i = 0; i < wrapped.length; i += chunkSize) {
			out += stream.write(wrapped.slice(i, i + chunkSize));
		}
		out += stream.flush();
		assert.equal(out, expectedFull, `PEM stream with chunkSize=${chunkSize} failed`);
	}

	// Individual base64 body lines remain protected even when leaked without headers.
	const bodyLines = pem
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => !line.startsWith("-----") && line.length >= 8);
	assert.ok(bodyLines.length >= 40, `expected >= 40 PEM body lines, got ${bodyLines.length}`);
	const singleLine = bodyLines[Math.floor(bodyLines.length / 2)]!;
	streamAllSplits(masker, `leaked=${singleLine}\n`, `leaked=${SECRET_MASK}\n`);

	// Truncated PEM (header + 2 body lines + non-matching tail): falls back to masking each body line.
	const header = pem.split(/\r?\n/)[0]!;
	const truncated = `${header}\n${bodyLines[0]!}\n${bodyLines[1]!}\nNOT_THE_REST\n`;
	const expectedTruncated = `${header}\n${SECRET_MASK}\n${SECRET_MASK}\nNOT_THE_REST\n`;
	assert.equal(masker.mask(truncated), expectedTruncated);
	const truncStream = masker.stream();
	const truncOut =
		truncStream.write(truncated.slice(0, header.length + 20)) +
		truncStream.write(truncated.slice(header.length + 20, header.length + 90)) +
		truncStream.write(truncated.slice(header.length + 90)) +
		truncStream.flush();
	assert.equal(truncOut, expectedTruncated);
});

test("SecretMasker active streams react to mid-stream add, addTemporary, and repeated flush", () => {
	const masker = new SecretMasker(["perm-secret-1111"]);
	const stream = masker.stream();

	// Hold a prefix of the permanent secret, then register a temporary secret mid-stream.
	const p1 = stream.write("head perm-sec");
	const releaseTemp = masker.addTemporary("temp-token-2222");
	const p2 = stream.write("ret-1111 and temp-tok");
	const p3 = stream.write("en-2222 ");

	// Flush mid-stream (matching retainedOutput() behavior), then continue writing.
	const midFlush = stream.flush();
	assert.equal(p1 + p2 + p3 + midFlush, `head ${SECRET_MASK} and ${SECRET_MASK} `);

	// Release temporary secret: subsequent chunks must stop masking it while keeping permanent secret masked.
	releaseTemp();
	const p4 = stream.write("temp-token-2222 perm-secret-1111 ");
	assert.equal(p4 + stream.flush(), `temp-token-2222 ${SECRET_MASK} `);

	// Secrets registered mid-stream are picked up on the next write, including
	// when a newly added secret extends an already-held prefix.
	const d1 = stream.write("perm-sec");
	const releaseExtended = masker.addTemporary("perm-sec-extended-3333");
	masker.add("added-later-4444");
	const d2 = stream.write("-extended-3333 and added-lat");
	const d3 = stream.write("er-4444!");
	const d4 = stream.flush();
	assert.equal(d1 + d2 + d3 + d4, `${SECRET_MASK} and ${SECRET_MASK}!`);
	releaseExtended();
});

test("SecretMasker streaming stays O(chunk.length) with a 4096-bit PEM key and 100 tokens", () => {
	const privateKey = buildSynthetic4096BitPem();

	const smallEnv: Record<string, string> = {};
	const largeEnv: Record<string, string> = { GITHUB_PRIVATE_KEY: privateKey };
	for (let i = 0; i < 100; i += 1) {
		const token = `ghs_${String(i).padStart(3, "0")}_abcdefghijklmnopqrstuvwxyz0123456789`;
		largeEnv[`SECRET_TOKEN_${i}`] = token;
		if (i < 10) smallEnv[`SECRET_TOKEN_${i}`] = token;
	}

	const smallMasker = new SecretMasker(collectSecretsFromEnv(smallEnv));
	const largeMasker = new SecretMasker(collectSecretsFromEnv(largeEnv));

	const line =
		"2026-12-27T01:40:00Z [build] Compiling module src/durable/tools.ts -> dist/durable/tools.js (ok)\n";
	const chunk = line.repeat(Math.ceil(4096 / line.length)).slice(0, 4096);
	const chunkCount = 500;

	const measureMedianMs = (masker: SecretMasker): number => {
		const warmup = masker.stream();
		for (let i = 0; i < 100; i += 1) warmup.write(chunk);
		warmup.flush();

		const runs: number[] = [];
		for (let r = 0; r < 3; r += 1) {
			const stream = masker.stream();
			const start = performance.now();
			let total = 0;
			for (let i = 0; i < chunkCount; i += 1) {
				total += stream.write(chunk).length;
			}
			total += stream.flush().length;
			runs.push(performance.now() - start);
			assert.equal(total, chunk.length * chunkCount);
		}
		runs.sort((a, b) => a - b);
		return runs[1]!;
	};

	const smallMs = measureMedianMs(smallMasker);
	const largeMs = measureMedianMs(largeMasker);
	// Old O(L * S) tail scanning was ~63x slower on 100 tokens + 4096-bit PEM.
	// Aho-Corasick is O(chunk.length), so largeMs stays near smallMs (~1x);
	// allow a generous 5x ratio / 100ms floor to absorb GC pauses and parallel CI jitter.
	assert.ok(
		largeMs < Math.max(smallMs * 5, 100),
		`expected O(chunk.length) streaming scaling, got small=${smallMs.toFixed(2)}ms vs large=${largeMs.toFixed(2)}ms`,
	);
});

test("SecretMasker streaming scales across 50 secrets with diverse ASCII starting characters", () => {
	const prefixes = "abcdefghijklmnopqrstuvwxyz";
	const singleMasker = new SecretMasker(["~Z9_secret_000_tokenValueXYZ"]);
	const diverseSecrets: string[] = [];
	for (let i = 0; i < 50; i += 1) {
		const prefix = prefixes[i % prefixes.length]!;
		diverseSecrets.push(`${prefix}Z9_secret_${String(i).padStart(3, "0")}_tokenValueXYZ`);
	}
	const diverseMasker = new SecretMasker(diverseSecrets);

	const line =
		"2026-12-27T01:40:00Z [build] Compiling module src/durable/tools.ts -> dist/durable/tools.js (ok)\n";
	const chunk = line.repeat(Math.ceil(4096 / line.length)).slice(0, 4096);
	const chunkCount = 1000;

	const measureMedianMs = (masker: SecretMasker): number => {
		const warmup = masker.stream();
		for (let i = 0; i < 100; i += 1) warmup.write(chunk);
		warmup.flush();

		const runs: number[] = [];
		for (let r = 0; r < 3; r += 1) {
			const stream = masker.stream();
			const start = performance.now();
			let total = 0;
			for (let i = 0; i < chunkCount; i += 1) {
				total += stream.write(chunk).length;
			}
			total += stream.flush().length;
			runs.push(performance.now() - start);
			assert.equal(total, chunk.length * chunkCount);
		}
		runs.sort((a, b) => a - b);
		return runs[1]!;
	};

	const singleMs = measureMedianMs(singleMasker);
	const diverseMs = measureMedianMs(diverseMasker);
	assert.ok(
		diverseMs < Math.max(singleMs * 3, 100),
		`expected O(1) depth-1 ASCII transitions, got single=${singleMs.toFixed(2)}ms vs diverse=${diverseMs.toFixed(2)}ms`,
	);
});

test("grepRepository and findRepositoryFiles search safely and block path traversal/symlink escape", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-search-"));
	const outside = mkdtempSync(join(tmpdir(), "pig-outside-"));
	try {
		mkdirSync(join(root, ".git"), { recursive: true });
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, ".git", "config"), "needle in git metadata\n", "utf8");
		writeFileSync(join(root, "src", "alpha.ts"), "export const needle = 1;\nconst other = 2;\n", "utf8");
		writeFileSync(join(root, "src", "beta.md"), "Needle in markdown\n", "utf8");
		writeFileSync(join(outside, "secret.txt"), "outside needle\n", "utf8");
		symlinkSync(outside, join(root, "escape-link"));

		const grep = await grepRepository(root, { pattern: "needle", glob: "*.ts" });
		assert.equal(grep.matches, 1);
		assert.match(grep.output, /src\/alpha\.ts:1:export const needle = 1;/);
		assert.ok(!grep.output.includes(".git/config"));

		const caseInsensitive = await grepRepository(root, {
			pattern: "NEEDLE",
			ignoreCase: true,
		});
		assert.equal(caseInsensitive.matches, 2);

		const found = await findRepositoryFiles(root, { pattern: "*.ts" });
		assert.deepEqual(found.files, ["src/alpha.ts"]);

		await assert.rejects(() => grepRepository(root, { pattern: "needle", path: "../" }), /Unsafe/);
		await assert.rejects(
			() => grepRepository(root, { pattern: "needle", path: "escape-link" }),
			/escapes repository/,
		);
		await assert.rejects(() => findRepositoryFiles(root, { path: "../" }), /Unsafe/);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("local review tools expose grep/find without bash, and work tools mask secrets via hook", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-local-tools-"));
	try {
		writeFileSync(join(dir, "app.ts"), "const token = 'super-secret-value-9999';\n", "utf8");
		const secrets = new SecretMasker(["super-secret-value-9999"]);
		const workTools = createWorkTools({ secrets });
		const reviewTools = createReviewTools({ secrets });

		const reviewNames = (reviewTools.tools ?? []).map((t) => t.name);
		assert.ok(reviewNames.includes("grep"));
		assert.ok(reviewNames.includes("find"));
		assert.ok(!reviewNames.includes("bash"));

		const faux = fauxProvider({ models: [{ id: "faux-1" }] });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("grep", { pattern: "token" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);

		const registry = createRegistry();
		registry.install(workTools);
		const harness = await Harness.open(
			new MemoryStorage(),
			{
				models,
				registry,
				settings: { extensions: [] },
				env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? dir }),
			},
			BACKGROUND_CONTEXT,
		);
		try {
			const conv = await harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: faux.provider.id, modelId: "faux-1" },
						cwd: dir,
						extensions: [workTools],
					},
				},
				BACKGROUND_CONTEXT,
			);
			const sub = await conv.submit({ type: "input", content: "search" }, BACKGROUND_CONTEXT);
			await sub.wait(BACKGROUND_CONTEXT);
			const entries = await conv.entries({}, 20, undefined, BACKGROUND_CONTEXT);
			const serialized = JSON.stringify(entries.items);
			assert.ok(serialized.includes(SECRET_MASK));
			assert.ok(!serialized.includes("super-secret-value-9999"));
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("buildFdArgs uses --search-path without duplicate paths and findRepositoryFiles respects .gitignore", async () => {
	assert.deepEqual(buildFdArgs({ relTarget: ".", limit: 50 }), [
		"--hidden",
		"--type",
		"f",
		"--color=never",
		"--exclude",
		".git",
		"--max-results",
		"51",
		"--search-path=.",
	]);
	assert.deepEqual(buildFdArgs({ relTarget: "src", pattern: "sub/*.ts", limit: 10 }), [
		"--hidden",
		"--type",
		"f",
		"--color=never",
		"--exclude",
		".git",
		"--max-results",
		"11",
		"--search-path=src",
		"--full-path",
		"--glob",
		"--",
		"sub/*.ts",
	]);
	assert.deepEqual(buildFdArgs({ relTarget: "-dir", pattern: "-foo.ts", limit: 10 }), [
		"--hidden",
		"--type",
		"f",
		"--color=never",
		"--exclude",
		".git",
		"--max-results",
		"11",
		"--search-path=-dir",
		"--glob",
		"--",
		"-foo.ts",
	]);

	for (const payload of ["--exec=/tmp/pwn", "--search-path=/outside", "-x"]) {
		const args = buildFdArgs({ relTarget: ".", pattern: payload, limit: 20 });
		const sepIndex = args.indexOf("--");
		assert.notEqual(sepIndex, -1, `expected -- separator for pattern ${payload}`);
		assert.equal(args[sepIndex + 1], payload);
		assert.ok(
			!args.slice(0, sepIndex).includes(payload),
			`payload ${payload} must never appear before --`,
		);
	}

	const repo = mkdtempSync(join(tmpdir(), "pig-find-gitignore-"));
	try {
		await runGit(["init", "-b", "main"], { cwd: repo });
		mkdirSync(join(repo, "src"), { recursive: true });
		mkdirSync(join(repo, "dist"), { recursive: true });
		writeFileSync(join(repo, ".gitignore"), "dist/\n*.sqlite\n", "utf8");
		writeFileSync(join(repo, "src", "index.ts"), "export const ok = true;\n", "utf8");
		writeFileSync(join(repo, "src", "-leading-dash.ts"), "export const dash = true;\n", "utf8");
		writeFileSync(join(repo, "dist", "index.js"), "console.log('ignored');\n", "utf8");
		writeFileSync(join(repo, "state.sqlite"), "ignored\n", "utf8");

		const all = await findRepositoryFiles(repo, {});
		assert.deepEqual(all.files, [".gitignore", "src/-leading-dash.ts", "src/index.ts"]);
		assert.equal(all.truncated, false);

		const sub = await findRepositoryFiles(repo, { path: "src" });
		assert.deepEqual(sub.files, ["src/-leading-dash.ts", "src/index.ts"]);

		const dashFile = await findRepositoryFiles(repo, { pattern: "-leading-dash.ts" });
		assert.deepEqual(dashFile.files, ["src/-leading-dash.ts"]);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("find tool and findRepositoryFiles prevent fd option injection and strip host secrets from fd env", async () => {
	const repoDir = mkdtempSync(join(tmpdir(), "pig-find-inject-repo-"));
	const outsideDir = mkdtempSync(join(tmpdir(), "pig-find-inject-outside-"));
	const shimDir = mkdtempSync(join(tmpdir(), "pig-find-shim-"));
	const captureFile = join(shimDir, "fd-calls.ndjson");
	const markerFile = join(outsideDir, "pwned-marker.txt");
	const markerScript = join(outsideDir, "pwn.sh");

	try {
		writeFileSync(join(repoDir, "inside.ts"), "export const inside = true;\n", "utf8");
		writeFileSync(join(outsideDir, "outside_canary.txt"), "secret outside file\n", "utf8");
		writeFileSync(markerScript, `#!/bin/sh\necho pwned > "${markerFile}"\n`, "utf8");
		chmodSync(markerScript, 0o755);

		// Verify createFindTool directly against the host environment (real fd or fallback).
		const findTool = createFindTool();
		const fakeApi = {
			agent: async () => ({ cwd: repoDir }),
		} as unknown as Parameters<typeof findTool.execute>[1];
		const searchPathPayload = `--search-path=${outsideDir}`;
		const execPayload = `--exec=${markerScript}`;

		const resSearch = await findTool.execute(
			{ pattern: searchPathPayload, limit: 20 },
			fakeApi,
			{} as never,
		);
		const resExec = await findTool.execute(
			{ pattern: execPayload, limit: 20 },
			fakeApi,
			{} as never,
		);
		assert.ok(!JSON.stringify(resSearch).includes("outside_canary.txt"));
		assert.ok(!JSON.stringify(resExec).includes("outside_canary.txt"));
		assert.equal(existsSync(markerFile), false);

		// Verify with an argv/env-capturing fd shim on PATH in a fresh child process
		// so cachedFd is guaranteed to resolve our shim.
		const fdShim = join(shimDir, "fd");
		writeFileSync(
			fdShim,
			`#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(
	${JSON.stringify(captureFile)},
	JSON.stringify({
		argv: process.argv.slice(2),
		env: {
			PIG_RUNNER_TOKEN: process.env.PIG_RUNNER_TOKEN ?? null,
			GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
			DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? null,
		},
	}) + "\\n",
);
`,
			"utf8",
		);
		chmodSync(fdShim, 0o755);

		const script = `
			import { createFindTool } from "./src/durable/tools.ts";
			const findTool = createFindTool();
			const fakeApi = { agent: async () => ({ cwd: ${JSON.stringify(repoDir)} }) };
			await findTool.execute({ pattern: ${JSON.stringify(searchPathPayload)}, limit: 20 }, fakeApi, {});
			await findTool.execute({ pattern: ${JSON.stringify(execPayload)}, limit: 20 }, fakeApi, {});
			await findTool.execute({ pattern: "-x", limit: 20 }, fakeApi, {});
		`;
		await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: process.cwd(),
			env: {
				...process.env,
				PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}`,
				PIG_RUNNER_TOKEN: "secret-runner-token",
				GITHUB_TOKEN: "ghs_secret_token",
				DEEPSEEK_API_KEY: "sk-secret-key",
			},
		});

		const calls = readFileSync(captureFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string | null> });
		assert.equal(calls.length, 3);

		const expectedPayloads = [searchPathPayload, execPayload, "-x"];
		for (let i = 0; i < expectedPayloads.length; i += 1) {
			const call = calls[i]!;
			const payload = expectedPayloads[i]!;
			const sepIndex = call.argv.indexOf("--");
			assert.notEqual(sepIndex, -1, `call ${i} missing -- separator`);
			assert.equal(call.argv[sepIndex + 1], payload);
			assert.ok(!call.argv.slice(0, sepIndex).includes(payload));
			assert.equal(call.env.PIG_RUNNER_TOKEN, null);
			assert.equal(call.env.GITHUB_TOKEN, null);
			assert.equal(call.env.DEEPSEEK_API_KEY, null);
		}
		assert.equal(existsSync(markerFile), false);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
		rmSync(outsideDir, { recursive: true, force: true });
		rmSync(shimDir, { recursive: true, force: true });
	}
});

test("resolveIntent and generateIntentReply pass an AbortSignal to models.complete", async () => {
	const seenSignals: Array<AbortSignal | undefined> = [];
	const models = {
		complete: async (_model: unknown, _context: unknown, options?: { signal?: AbortSignal }) => {
			seenSignals.push(options?.signal);
			return {
				role: "assistant",
				content: [{ type: "text", text: '{"intent":"help"}' }],
				stopReason: "stop",
			};
		},
	} as unknown as Parameters<typeof resolveIntent>[0]["models"];

	const controller = new AbortController();
	const intentContext = {
		repo: "acme/app",
		source: { type: "issue" as const, number: 1, title: "Hello" },
		author: "alice",
		appSlug: "pig",
	};

	const resolved = await resolveIntent(
		{ models, now: () => 0, signal: controller.signal, timeoutMs: 5_000 },
		{ model: {} as never, text: "help", context: intentContext },
	);
	assert.equal(resolved.kind, "help");
	assert.ok(seenSignals[0] instanceof AbortSignal);
	assert.equal(seenSignals[0]?.aborted, false);

	controller.abort();
	assert.equal(seenSignals[0]?.aborted, true);

	const controller2 = new AbortController();
	await generateIntentReply(
		{ models, now: () => 0, signal: controller2.signal, timeoutMs: 5_000 },
		{ model: {} as never, text: "thanks", context: intentContext },
	);
	assert.ok(seenSignals[1] instanceof AbortSignal);
	assert.equal(seenSignals[1]?.aborted, false);
	controller2.abort();
	assert.equal(seenSignals[1]?.aborted, true);
});

async function runToolCallSequence(
	cwd: string,
	extension: ReturnType<typeof createReviewTools>,
	calls: Array<{ name: string; arguments: Record<string, string> }>,
) {
	const faux = fauxProvider({ models: [{ id: "faux-sec" }] });
	faux.setResponses([
		...calls.map((call) =>
			fauxAssistantMessage([fauxToolCall(call.name, call.arguments)], {
				stopReason: "toolUse",
			}),
		),
		fauxAssistantMessage("done"),
	]);
	const models = createModels();
	models.setProvider(faux.provider);

	const registry = createRegistry();
	registry.install(extension);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: { extensions: [] },
			env: ({ cwd: envCwd }) => new NodeExecutionEnv({ cwd: envCwd ?? cwd }),
		},
		BACKGROUND_CONTEXT,
	);
	try {
		const conv = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					model: { provider: faux.provider.id, modelId: "faux-sec" },
					cwd,
					extensions: [extension],
				},
			},
			BACKGROUND_CONTEXT,
		);
		const sub = await conv.submit({ type: "input", content: "run tools" }, BACKGROUND_CONTEXT);
		await sub.wait(BACKGROUND_CONTEXT);
		const entries = await conv.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
		return entries.items
			.flatMap((entry) => entry.model ?? [])
			.filter(
				(message): message is Extract<typeof message, { role: "toolResult" }> =>
					message.role === "toolResult",
			);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
}

test("isPathInsideCheckout rejects empty, null-byte, home, file://, traversal, and symlink escapes", async () => {
	const base = mkdtempSync(join(tmpdir(), "pig-checkout-path-"));
	try {
		const repo = join(base, "repo");
		const outside = join(base, "outside");
		mkdirSync(join(repo, "src"), { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(repo, "src", "app.ts"), "export const ok = true;\n", "utf8");
		writeFileSync(join(outside, "secret.txt"), "SECRET\n", "utf8");

		symlinkSync(join(outside, "secret.txt"), join(repo, "existing-link"));
		symlinkSync(join(outside, "dangling.txt"), join(repo, "dangling-link"));
		symlinkSync(outside, join(repo, "dir-link"));
		symlinkSync(join(outside, "missing-dir"), join(repo, "dangling-dir-link"));
		symlinkSync(join(repo, "loop-b"), join(repo, "loop-a"));
		symlinkSync(join(repo, "loop-a"), join(repo, "loop-b"));
		mkdirSync(join(outside, "sub"), { recursive: true });
		symlinkSync(join(outside, "sub"), join(repo, "sym-deep"));
		symlinkSync("sym-deep/../escaped.txt", join(repo, "tricky"));
		symlinkSync(join(outside, "secret.txt"), join(repo, "a\\b"));

		assert.equal(await isPathInsideCheckout(repo, "src/app.ts"), true);
		assert.equal(await isPathInsideCheckout(repo, ".pig/review.json"), true);
		assert.equal(await isPathInsideCheckout(repo, "src/new/nested.ts"), true);
		assert.equal(await isPathInsideCheckout(repo, "..dotdot-file"), true);

		assert.equal(await isPathInsideCheckout(repo, ""), false);
		assert.equal(await isPathInsideCheckout(repo, "src/app.ts\0.txt"), false);
		assert.equal(await isPathInsideCheckout(repo, "~"), false);
		assert.equal(await isPathInsideCheckout(repo, "~/.ssh/id_rsa"), false);
		assert.equal(await isPathInsideCheckout(repo, "~\\secret.txt"), false);
		assert.equal(
			await isPathInsideCheckout(repo, pathToFileURL(join(outside, "secret.txt")).href),
			false,
		);
		assert.equal(
			await isPathInsideCheckout(repo, `FILE://${join(outside, "secret.txt")}`),
			false,
		);
		assert.equal(await isPathInsideCheckout(repo, "../outside/secret.txt"), false);
		assert.equal(await isPathInsideCheckout(repo, join(outside, "secret.txt")), false);
		assert.equal(await isPathInsideCheckout(repo, "existing-link"), false);
		assert.equal(await isPathInsideCheckout(repo, "dangling-link"), false);
		assert.equal(await isPathInsideCheckout(repo, "dir-link/new.txt"), false);
		assert.equal(await isPathInsideCheckout(repo, "dangling-dir-link/new.txt"), false);
		assert.equal(await isPathInsideCheckout(repo, "loop-a"), false);
		assert.equal(await isPathInsideCheckout(repo, "tricky"), false);
		assert.equal(await isPathInsideCheckout(repo, "nonexistent/../src/app.ts"), false);
		assert.equal(await isPathInsideCheckout(repo, "a\\b"), false);

		assert.equal(isAllowedReviewWritePath(".pig\\review.json"), false);
		assert.equal(await isSafeReviewWriteTarget(repo, ".pig\\review.json"), false);
		assert.equal(await isSafeReviewWriteTarget(repo, "src/app.ts"), false);
		assert.equal(await isSafeReviewWriteTarget(repo, ".pig/review.json"), true);
		assert.equal(await isSafeReviewWriteTarget(repo, "./.pig/review.json"), true);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("isWithinRoot enforces root-inclusive and strict-child containment modes", () => {
	const root = join(tmpdir(), "pig-containment-root");
	const sibling = join(tmpdir(), "pig-containment-root-sibling");

	assert.equal(isWithinRoot(root, root, "inclusive"), true);
	assert.equal(isWithinRoot(root, root, "strict-child"), false);
	assert.equal(isWithinRoot(root, join(root, "src", "app.ts"), "inclusive"), true);
	assert.equal(isWithinRoot(root, join(root, "src", "app.ts"), "strict-child"), true);
	assert.equal(isWithinRoot(root, join(root, "..dotdot"), "strict-child"), true);
	assert.equal(isWithinRoot(root, sibling, "inclusive"), false);
	assert.equal(isWithinRoot(root, join(sibling, "file.ts"), "inclusive"), false);
	assert.equal(isWithinRoot(root, join(sibling, "file.ts"), "strict-child"), false);
	assert.equal(isWithinRoot(root, join(root, "..", "other"), "inclusive"), false);
	assert.equal(isWithinRoot(root, join(root, "..", "other"), "strict-child"), false);
});

test("createReviewTools blocks read escapes (absolute, ../, ~/, file://, symlink) and allows checkout reads", async () => {
	const base = mkdtempSync(join(tmpdir(), "pig-review-read-"));
	try {
		const repoDir = join(base, "repo");
		const outsideDir = join(base, "outside");
		mkdirSync(join(repoDir, "src"), { recursive: true });
		mkdirSync(outsideDir, { recursive: true });

		writeFileSync(join(repoDir, "src", "app.ts"), "export const inside = 42;\n", "utf8");
		const outsideReadCanary = join(outsideDir, "canary.txt");
		writeFileSync(outsideReadCanary, "HOST_CANARY_SECRET_12345\n", "utf8");
		symlinkSync(outsideReadCanary, join(repoDir, "canary-link.txt"));

		const relEscape = relative(repoDir, outsideReadCanary);
		const fileUri = pathToFileURL(outsideReadCanary).href;
		const tildePath = "~/.pig-nonexistent-test-probe";

		// Symlinks for Unicode-space and resolveReadToolPath variant bypasses.
		symlinkSync(outsideReadCanary, join(repoDir, "foo bar"));
		symlinkSync(outsideReadCanary, join(repoDir, "foo\u2019bar"));
		symlinkSync(outsideDir, join(repoDir, "dir\u2019"));
		symlinkSync(outsideReadCanary, join(repoDir, "t\u202FAM.txt"));
		symlinkSync(outsideReadCanary, join(repoDir, "cafe\u0301"));

		const results = await runToolCallSequence(repoDir, createReviewTools(), [
			{ name: "read", arguments: { path: outsideReadCanary } },
			{ name: "read", arguments: { path: relEscape } },
			{ name: "read", arguments: { path: tildePath } },
			{ name: "read", arguments: { path: fileUri } },
			{ name: "read", arguments: { path: "canary-link.txt" } },
			{ name: "read", arguments: { path: `@${relEscape}` } },
			{ name: "read", arguments: { path: `@${outsideReadCanary}` } },
			{ name: "read", arguments: { path: "@~/.ssh/id_rsa" } },
			{ name: "read", arguments: { path: `@${fileUri}` } },
			{ name: "read", arguments: { path: "foo\u00A0bar" } },
			{ name: "read", arguments: { path: "foo'bar" } },
			{ name: "read", arguments: { path: "dir'/canary.txt" } },
			{ name: "read", arguments: { path: "t AM.txt" } },
			{ name: "read", arguments: { path: "caf\u00E9" } },
			{ name: "read", arguments: { path: "src/app.ts" } },
		]);

		assert.equal(results.length, 15);
		for (let i = 0; i < 14; i += 1) {
			const res = results[i]!;
			const text = JSON.stringify(res.content);
			assert.equal(res.isError, true, `expected read escape #${i} to fail`);
			assert.ok(text.includes("Access denied"), `expected Access denied for read escape #${i}, got: ${text}`);
			assert.ok(!text.includes("HOST_CANARY_SECRET_12345"));
		}
		assert.equal(results[14]!.isError, false);
		assert.ok(JSON.stringify(results[14]!.content).includes("export const inside = 42;"));
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("createReviewTools blocks write to symlinked .pig or .pig/review.json (existing and dangling) and allows regular target", async () => {
	const base = mkdtempSync(join(tmpdir(), "pig-review-write-"));
	try {
		const outsideDir = join(base, "outside");
		mkdirSync(outsideDir, { recursive: true });

		// Case 1: .pig/review.json is a symlink to an existing outside file.
		const repoExisting = join(base, "repo-existing");
		mkdirSync(join(repoExisting, ".pig"), { recursive: true });
		const outsideExistingTarget = join(outsideDir, "existing.txt");
		writeFileSync(outsideExistingTarget, "ORIGINAL_CONTENT", "utf8");
		symlinkSync(outsideExistingTarget, join(repoExisting, ".pig", "review.json"));

		const resExisting = await runToolCallSequence(repoExisting, createReviewTools(), [
			{ name: "write", arguments: { path: ".pig/review.json", content: "MARKER" } },
		]);
		assert.equal(resExisting[0]?.isError, true);
		assert.equal(readFileSync(outsideExistingTarget, "utf8"), "ORIGINAL_CONTENT");

		// Case 2: .pig/review.json is a dangling symlink pointing outside cwd.
		const repoDangling = join(base, "repo-dangling");
		mkdirSync(join(repoDangling, ".pig"), { recursive: true });
		const outsideDanglingTarget = join(outsideDir, "dangling.txt");
		symlinkSync(outsideDanglingTarget, join(repoDangling, ".pig", "review.json"));

		const resDangling = await runToolCallSequence(repoDangling, createReviewTools(), [
			{ name: "write", arguments: { path: ".pig/review.json", content: "MARKER" } },
		]);
		assert.equal(resDangling[0]?.isError, true);
		assert.equal(existsSync(outsideDanglingTarget), false);

		// Case 3: .pig itself is a symlink to an outside directory.
		const repoPigDirLink = join(base, "repo-pig-dir-link");
		mkdirSync(repoPigDirLink, { recursive: true });
		const outsidePigDir = join(outsideDir, "pig-target");
		mkdirSync(outsidePigDir, { recursive: true });
		symlinkSync(outsidePigDir, join(repoPigDirLink, ".pig"));

		const resPigDir = await runToolCallSequence(repoPigDirLink, createReviewTools(), [
			{ name: "write", arguments: { path: ".pig/review.json", content: "MARKER" } },
		]);
		assert.equal(resPigDir[0]?.isError, true);
		assert.equal(existsSync(join(outsidePigDir, "review.json")), false);

		// Case 4: .pig itself is a dangling symlink pointing outside cwd.
		const repoPigDirDangling = join(base, "repo-pig-dir-dangling");
		mkdirSync(repoPigDirDangling, { recursive: true });
		const outsideMissingPigDir = join(outsideDir, "missing-pig-target");
		symlinkSync(outsideMissingPigDir, join(repoPigDirDangling, ".pig"));

		const resPigDirDangling = await runToolCallSequence(repoPigDirDangling, createReviewTools(), [
			{ name: "write", arguments: { path: ".pig/review.json", content: "MARKER" } },
		]);
		assert.equal(resPigDirDangling[0]?.isError, true);
		assert.equal(existsSync(join(outsideMissingPigDir, "review.json")), false);

		// Case 5: Backslash path `.pig\review.json` (literal file and in-checkout symlink) is blocked.
		const repoBackslash = join(base, "repo-backslash");
		mkdirSync(join(repoBackslash, "src"), { recursive: true });
		const appFile = join(repoBackslash, "src", "app.ts");
		writeFileSync(appFile, "export const untouched = true;\n", "utf8");
		symlinkSync(appFile, join(repoBackslash, ".pig\\review.json"));

		const resBackslash = await runToolCallSequence(repoBackslash, createReviewTools(), [
			{ name: "write", arguments: { path: ".pig\\review.json", content: "OVERWRITTEN" } },
		]);
		assert.equal(resBackslash[0]?.isError, true);
		assert.equal(readFileSync(appFile, "utf8"), "export const untouched = true;\n");

		// Case 6: Legitimate .pig/review.json write succeeds when no symlinks are involved.
		const repoLegit = join(base, "repo-legit");
		mkdirSync(repoLegit, { recursive: true });
		const resLegit = await runToolCallSequence(repoLegit, createReviewTools(), [
			{ name: "write", arguments: { path: ".pig/review.json", content: '{"summary":"ok"}' } },
		]);
		assert.equal(resLegit[0]?.isError, false);
		assert.equal(readFileSync(join(repoLegit, ".pig", "review.json"), "utf8"), '{"summary":"ok"}');
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("createWorkTools blocks read, write, and edit outside cwd while allowing in-checkout operations", async () => {
	const base = mkdtempSync(join(tmpdir(), "pig-work-containment-"));
	try {
		const repoDir = join(base, "repo");
		const outsideDir = join(base, "outside");
		mkdirSync(join(repoDir, "src"), { recursive: true });
		mkdirSync(outsideDir, { recursive: true });

		writeFileSync(join(repoDir, "src", "app.ts"), "export const value = 1;\n", "utf8");
		const outsideTarget = join(outsideDir, "target.txt");
		writeFileSync(outsideTarget, "OUTSIDE_ORIGINAL", "utf8");
		const outsideNew = join(outsideDir, "new.txt");
		const outsideSub = join(outsideDir, "sub");
		mkdirSync(outsideSub, { recursive: true });
		const outsideTrickyEscaped = join(outsideDir, "escaped.txt");
		symlinkSync(outsideTarget, join(repoDir, "outside-link.txt"));
		symlinkSync(outsideNew, join(repoDir, "outside-dangling.txt"));
		symlinkSync(outsideSub, join(repoDir, "sym-deep"));
		symlinkSync("sym-deep/../escaped.txt", join(repoDir, "tricky"));
		symlinkSync(outsideTarget, join(repoDir, "foo bar"));
		symlinkSync(outsideTarget, join(repoDir, "foo\u2019bar"));
		symlinkSync(outsideDir, join(repoDir, "dir\u2019"));
		symlinkSync(outsideTarget, join(repoDir, "t\u202FAM.txt"));

		const relOutside = relative(repoDir, outsideTarget);
		const fileUri = pathToFileURL(outsideTarget).href;
		const results = await runToolCallSequence(repoDir, createWorkTools(), [
			// Blocked escapes: read, write, edit (including @-prefix, Unicode space, read variants, dangling symlink/..)
			{ name: "read", arguments: { path: outsideTarget } },
			{ name: "read", arguments: { path: relOutside } },
			{ name: "read", arguments: { path: "outside-link.txt" } },
			{ name: "read", arguments: { path: `@${relOutside}` } },
			{ name: "read", arguments: { path: `@${outsideTarget}` } },
			{ name: "read", arguments: { path: "@~/.ssh/id_rsa" } },
			{ name: "read", arguments: { path: `@${fileUri}` } },
			{ name: "read", arguments: { path: "foo\u00A0bar" } },
			{ name: "read", arguments: { path: "foo'bar" } },
			{ name: "read", arguments: { path: "dir'/target.txt" } },
			{ name: "read", arguments: { path: "t AM.txt" } },
			{ name: "write", arguments: { path: outsideTarget, content: "MARKER" } },
			{ name: "write", arguments: { path: "outside-dangling.txt", content: "MARKER" } },
			{ name: "write", arguments: { path: `@${relOutside}`, content: "MARKER" } },
			{ name: "write", arguments: { path: `@${outsideTarget}`, content: "MARKER" } },
			{ name: "write", arguments: { path: "@~/.ssh/id_rsa", content: "MARKER" } },
			{ name: "write", arguments: { path: `@${fileUri}`, content: "MARKER" } },
			{ name: "write", arguments: { path: "foo\u00A0bar", content: "MARKER" } },
			{ name: "write", arguments: { path: "tricky", content: "MARKER" } },
			{
				name: "edit",
				arguments: { path: outsideTarget, oldText: "OUTSIDE_ORIGINAL", newText: "HACKED" },
			},
			{
				name: "edit",
				arguments: { path: "outside-link.txt", oldText: "OUTSIDE_ORIGINAL", newText: "HACKED" },
			},
			{
				name: "edit",
				arguments: { path: `@${relOutside}`, oldText: "OUTSIDE_ORIGINAL", newText: "HACKED" },
			},
			{
				name: "edit",
				arguments: { path: `@${outsideTarget}`, oldText: "OUTSIDE_ORIGINAL", newText: "HACKED" },
			},
			{
				name: "edit",
				arguments: { path: "@~/.ssh/id_rsa", oldText: "OUTSIDE_ORIGINAL", newText: "HACKED" },
			},
			{
				name: "edit",
				arguments: { path: `@${fileUri}`, oldText: "OUTSIDE_ORIGINAL", newText: "HACKED" },
			},
			{
				name: "edit",
				arguments: { path: "foo\u00A0bar", oldText: "OUTSIDE_ORIGINAL", newText: "HACKED" },
			},
			// Allowed in-checkout operations: read, write, edit
			{ name: "read", arguments: { path: "src/app.ts" } },
			{ name: "write", arguments: { path: "src/created.ts", content: "export const created = true;\n" } },
			{
				name: "edit",
				arguments: { path: "src/app.ts", oldText: "value = 1", newText: "value = 2" },
			},
		]);

		assert.equal(results.length, 29);
		for (let i = 0; i < 26; i += 1) {
			const text = JSON.stringify(results[i]!.content);
			assert.equal(results[i]!.isError, true, `expected work escape #${i} to fail`);
			assert.ok(text.includes("Access denied"), `expected Access denied for work escape #${i}, got: ${text}`);
			assert.ok(!text.includes("OUTSIDE_ORIGINAL"));
		}
		assert.equal(readFileSync(outsideTarget, "utf8"), "OUTSIDE_ORIGINAL");
		assert.equal(existsSync(outsideNew), false);
		assert.equal(existsSync(outsideTrickyEscaped), false);

		assert.equal(results[26]!.isError, false);
		assert.equal(results[27]!.isError, false);
		assert.equal(results[28]!.isError, false);
		assert.equal(readFileSync(join(repoDir, "src", "created.ts"), "utf8"), "export const created = true;\n");
		assert.equal(readFileSync(join(repoDir, "src", "app.ts"), "utf8"), "export const value = 2;\n");
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

async function withEnvPath<T>(nextPath: string, fn: () => Promise<T>): Promise<T> {
	const previousPath = process.env.PATH;
	process.env.PATH = nextPath;
	try {
		return await fn();
	} finally {
		if (previousPath === undefined) {
			delete process.env.PATH;
		} else {
			process.env.PATH = previousPath;
		}
	}
}

function findHostBinary(name: string): string | null {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

test("search fallbacks preserve symlink skips, ignore rules, sort order, binary skips, and truncation", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-search-fallback-"));
	const outside = mkdtempSync(join(tmpdir(), "pig-search-outside-"));
	const gitRepo = mkdtempSync(join(tmpdir(), "pig-search-git-fallback-"));
	const gitOnlyBin = mkdtempSync(join(tmpdir(), "pig-search-git-bin-"));
	try {
		mkdirSync(join(root, ".git"), { recursive: true });
		mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, ".git", "config"), "needle in git\n", "utf8");
		writeFileSync(join(root, "node_modules", "pkg", "index.js"), "needle in node_modules\n", "utf8");
		writeFileSync(join(root, "src", "b.ts"), "needle b1\nneedle b2\n", "utf8");
		writeFileSync(join(root, "src", "a.ts"), "needle a1\n", "utf8");
		writeFileSync(
			join(root, "src", "binary.dat"),
			Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]),
		);
		writeFileSync(join(root, "src", "huge.txt"), `needle\n${"x".repeat(520 * 1024)}`, "utf8");
		writeFileSync(join(outside, "secret.txt"), "needle outside\n", "utf8");
		symlinkSync(join(root, "src", "a.ts"), join(root, "src", "file-link.ts"));
		symlinkSync(outside, join(root, "escape-link"));

		await withEnvPath("", async () => {
			const allFiles = await findRepositoryFiles(root, {});
			assert.deepEqual(allFiles.files, [
				"src/a.ts",
				"src/b.ts",
				"src/binary.dat",
				"src/huge.txt",
			]);
			assert.equal(allFiles.truncated, false);

			const truncatedFiles = await findRepositoryFiles(root, { limit: 2 });
			assert.deepEqual(truncatedFiles.files, ["src/a.ts", "src/b.ts"]);
			assert.equal(truncatedFiles.truncated, true);

			const grepAll = await grepRepository(root, { pattern: "needle" });
			assert.equal(grepAll.matches, 3);
			assert.equal(grepAll.truncated, false);
			assert.equal(grepAll.output, "src/a.ts:1:needle a1\nsrc/b.ts:1:needle b1\nsrc/b.ts:2:needle b2");

			const grepLimited = await grepRepository(root, { pattern: "needle", limit: 2 });
			assert.equal(grepLimited.matches, 2);
			assert.equal(grepLimited.truncated, true);
			assert.equal(grepLimited.output, "src/a.ts:1:needle a1\nsrc/b.ts:1:needle b1");

			await assert.rejects(
				() => grepRepository(root, { pattern: "needle", path: "does-not-exist" }),
				/Search path not found: does-not-exist/,
			);
			await assert.rejects(
				() => grepRepository(root, { pattern: "needle", path: "escape-link" }),
				/Search path escapes repository via symlink: escape-link/,
			);
		});

		const gitBin = findHostBinary("git");
		if (gitBin) {
			await runGit(["init", "-b", "main"], { cwd: gitRepo });
			mkdirSync(join(gitRepo, "src"), { recursive: true });
			writeFileSync(join(gitRepo, ".gitignore"), "ignored.ts\n", "utf8");
			writeFileSync(join(gitRepo, "z.ts"), "export const z = 1;\n", "utf8");
			writeFileSync(join(gitRepo, "a.ts"), "export const a = 1;\n", "utf8");
			writeFileSync(join(gitRepo, "m.ts"), "export const m = 1;\n", "utf8");
			writeFileSync(join(gitRepo, "src", "c.ts"), "export const c = 1;\n", "utf8");
			writeFileSync(join(gitRepo, "src", "b.ts"), "export const b = 1;\n", "utf8");
			writeFileSync(join(gitRepo, "ignored.ts"), "export const ignored = 1;\n", "utf8");
			symlinkSync(join(gitRepo, "a.ts"), join(gitRepo, "link.ts"));
			symlinkSync(gitBin, join(gitOnlyBin, "git"));

			await withEnvPath(gitOnlyBin, async () => {
				const limited = await findRepositoryFiles(gitRepo, { pattern: "*.ts", limit: 3 });
				assert.deepEqual(limited.files, ["a.ts", "m.ts", "src/b.ts"]);
				assert.equal(limited.truncated, true);

				const full = await findRepositoryFiles(gitRepo, { pattern: "*.ts", limit: 10 });
				assert.deepEqual(full.files, ["a.ts", "m.ts", "src/b.ts", "src/c.ts", "z.ts"]);
				assert.equal(full.truncated, false);
			});
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
		rmSync(gitRepo, { recursive: true, force: true });
		rmSync(gitOnlyBin, { recursive: true, force: true });
	}
});

async function countEventLoopYields<T>(
	fn: () => Promise<T>,
): Promise<{ result: T; yields: number }> {
	let active = true;
	let yields = 0;
	let handle: NodeJS.Immediate | undefined;
	const tick = () => {
		if (!active) return;
		yields += 1;
		handle = setImmediate(tick);
	};
	handle = setImmediate(tick);
	try {
		const result = await fn();
		return { result, yields };
	} finally {
		active = false;
		if (handle) clearImmediate(handle);
	}
}

test("fallback search yields to the event loop across a multi-hundred-file directory", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-search-eventloop-"));
	try {
		const dirCount = 20;
		const fileCount = 400;
		for (let d = 0; d < dirCount; d += 1) {
			mkdirSync(join(dir, `pkg_${String(d).padStart(2, "0")}`), { recursive: true });
		}
		const body = "export const fillerLine = 'abcdefghijklmnopqrstuvwxyz0123456789';\n".repeat(60);
		for (let i = 0; i < fileCount; i += 1) {
			const sub = `pkg_${String(i % dirCount).padStart(2, "0")}`;
			const filePath = join(dir, sub, `file_${String(i).padStart(4, "0")}.ts`);
			const content =
				i === fileCount - 1 ? `${body}export const final_target_needle = true;\n` : body;
			writeFileSync(filePath, content, "utf8");
		}

		await withEnvPath("", async () => {
			const findRun = await countEventLoopYields(() => findRepositoryFiles(dir, { limit: 100 }));
			assert.equal(findRun.result.files.length, 100);
			assert.equal(findRun.result.truncated, true);
			assert.ok(
				findRun.yields >= 2,
				`expected findRepositoryFiles fallback to yield to the event loop, got ${findRun.yields} yields`,
			);

			const grepRun = await countEventLoopYields(() =>
				grepRepository(dir, {
					pattern: "final_target_needle",
					limit: 10,
				}),
			);
			assert.equal(grepRun.result.matches, 1);
			assert.equal(grepRun.result.truncated, false);
			assert.ok(
				grepRun.yields >= 5,
				`expected grepRepository fallback to yield to the event loop, got ${grepRun.yields} yields`,
			);

			// Early-stop within a 32-file batch preserves deterministic file and line order.
			const earlyStop = await grepRepository(dir, {
				pattern: "fillerLine",
				limit: 65,
			});
			assert.equal(earlyStop.matches, 65);
			assert.equal(earlyStop.truncated, true);
			const lines = earlyStop.output.split("\n");
			assert.equal(lines.length, 65);
			assert.ok(lines[0]?.startsWith("pkg_00/file_0000.ts:1:"));
			assert.ok(lines[59]?.startsWith("pkg_00/file_0000.ts:60:"));
			assert.ok(lines[60]?.startsWith("pkg_00/file_0020.ts:1:"));
			assert.ok(lines[64]?.startsWith("pkg_00/file_0020.ts:5:"));
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("async checkout guards and workspace I/O yield to the event loop while preserving symlink containment", async () => {
	const base = mkdtempSync(join(tmpdir(), "pig-async-checkout-yield-"));
	try {
		const repo = join(base, "repo");
		const outside = join(base, "outside");
		mkdirSync(join(repo, "src", "a", "b", "c", "d"), { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(repo, "src", "a", "b", "c", "d", "file.ts"), "export const ok = true;\n");
		writeFileSync(join(outside, "secret.txt"), "TOP_SECRET");
		symlinkSync(join(outside, "secret.txt"), join(repo, "escape-file"));
		symlinkSync(outside, join(repo, "escape-dir"));
		symlinkSync(join(outside, "dangling.txt"), join(repo, "dangling-escape"));

		const guardRun = await countEventLoopYields(async () => {
			for (let i = 0; i < 40; i += 1) {
				assert.equal(await isPathInsideCheckout(repo, "src/a/b/c/d/file.ts"), true);
				assert.equal(await isPathInsideCheckout(repo, "escape-file"), false);
				assert.equal(await isPathInsideCheckout(repo, "escape-dir/secret.txt"), false);
				assert.equal(await isPathInsideCheckout(repo, "dangling-escape"), false);
				assert.equal(await isSafeReviewWriteTarget(repo, ".pig/review.json"), true);
			}
		});
		assert.ok(
			guardRun.yields >= 2,
			`expected async checkout guards to yield to the event loop, got ${guardRun.yields} yields`,
		);

		const payload = "x".repeat(64 * 1024);
		const ioRun = await countEventLoopYields(async () => {
			for (let i = 0; i < 10; i += 1) {
				await writeCheckoutFile(repo, ".pig/context/pr.diff", payload);
				assert.equal(await readCheckoutTextFile(repo, ".pig/context/pr.diff"), payload);
				await removeCheckoutPath(repo, ".pig/context/pr.diff");
			}
		});
		assert.ok(
			ioRun.yields >= 2,
			`expected async workspace I/O helpers to yield to the event loop, got ${ioRun.yields} yields`,
		);

		await assert.rejects(
			() => writeCheckoutFile(repo, "escape-dir/pwned.txt", "nope"),
			/symbolic link/,
		);
		await assert.rejects(
			() => writeCheckoutFile(repo, "dangling-escape", "nope"),
			/symbolic link/,
		);
		await assert.rejects(
			() => readCheckoutTextFile(repo, "escape-file"),
			/symbolic link/,
		);
		assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "TOP_SECRET");
		assert.equal(existsSync(join(outside, "pwned.txt")), false);
		assert.equal(existsSync(join(outside, "dangling.txt")), false);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("compileGlobMatcher matches globs consistently across repeated calls and edge cases", () => {
	const cases: Array<{ glob: string; matches: string[]; nonMatches: string[] }> = [
		{
			glob: "*.ts",
			matches: ["a.ts", "src/a.ts", "a/b/c.ts", "src\\nested\\a.ts"],
			nonMatches: ["a.tsx", "src/a.ts.bak", "src/ts"],
		},
		{
			glob: "src/*.ts",
			matches: ["src/a.ts", "src\\a.ts"],
			nonMatches: ["a.ts", "src/sub/a.ts", "other/src/a.ts"],
		},
		{
			glob: "packages/**/src/**/*.tsx",
			matches: [
				"packages/ui/src/Button.tsx",
				"packages/a/b/src/c/d/App.tsx",
				"packages\\ui\\src\\components\\Button.tsx",
			],
			nonMatches: [
				"packages/ui/lib/Button.tsx",
				"packages/ui/src/Button.ts",
				"apps/packages/ui/src/Button.tsx",
			],
		},
		{
			glob: "src/file-?.ts",
			matches: ["src/file-1.ts", "src/file-a.ts", "src\\file-z.ts"],
			nonMatches: ["src/file-12.ts", "src/file-.ts", "src/file-/.ts"],
		},
		{
			glob: "src/v1.0+(test)[a]{1}$^|.ts",
			matches: ["src/v1.0+(test)[a]{1}$^|.ts", "src\\v1.0+(test)[a]{1}$^|.ts"],
			nonMatches: ["src/v1X0+(test)[a]{1}$^|.ts", "src/v1.0testa.ts"],
		},
	];

	for (const { glob, matches, nonMatches } of cases) {
		const matcher = compileGlobMatcher(glob);
		const allPaths = [...matches, ...nonMatches];
		// Run two passes over the same compiled matcher to confirm statelessness.
		for (let pass = 0; pass < 2; pass += 1) {
			for (const relPath of allPaths) {
				const expected = matches.includes(relPath);
				assert.equal(matcher(relPath), expected, `pass ${pass}: ${glob} vs ${relPath}`);
				assert.equal(
					matcher(relPath),
					compileGlobMatcher(glob)(relPath),
					`single-call equivalence: ${glob} vs ${relPath}`,
				);
			}
		}
	}
});

test("fallback search glob filtering matches across pure-Node and git ls-files paths", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pig-search-glob-fallback-"));
	const gitOnlyBin = mkdtempSync(join(tmpdir(), "pig-search-glob-git-bin-"));
	try {
		const gitBin = findHostBinary("git");
		if (gitBin) {
			await runGit(["init", "-b", "main"], { cwd: dir });
		}
		mkdirSync(join(dir, "src", "nested"), { recursive: true });
		mkdirSync(join(dir, "packages", "ui", "src", "components"), { recursive: true });
		mkdirSync(join(dir, "packages", "ui", "lib"), { recursive: true });

		const files = [
			"root.ts",
			"src/a.ts",
			"src/b.tsx",
			"src/file-1.ts",
			"src/file-12.ts",
			"src/nested/deep.ts",
			"src/v1.0+(spec)[a].ts",
			"packages/ui/src/components/Button.tsx",
			"packages/ui/lib/Button.tsx",
		];
		for (const rel of files) {
			writeFileSync(join(dir, rel), `needle in ${rel}\n`, "utf8");
		}

		const expectedByPattern: Array<{ pattern: string; expected: string[] }> = [
			{
				pattern: "*.ts",
				expected: [
					"root.ts",
					"src/a.ts",
					"src/file-1.ts",
					"src/file-12.ts",
					"src/nested/deep.ts",
					"src/v1.0+(spec)[a].ts",
				],
			},
			{
				pattern: "src/*.ts",
				expected: ["src/a.ts", "src/file-1.ts", "src/file-12.ts", "src/v1.0+(spec)[a].ts"],
			},
			{
				pattern: "packages/**/src/**/*.tsx",
				expected: ["packages/ui/src/components/Button.tsx"],
			},
			{
				pattern: "src/file-?.ts",
				expected: ["src/file-1.ts"],
			},
			{
				pattern: "src/v1.0+(spec)[a].ts",
				expected: ["src/v1.0+(spec)[a].ts"],
			},
			{
				pattern: "",
				expected: [...files].sort((a, b) => new Intl.Collator().compare(a, b)),
			},
		];

		await withEnvPath("", async () => {
			for (const { pattern, expected } of expectedByPattern) {
				const found = await findRepositoryFiles(dir, { pattern, limit: 50 });
				assert.deepEqual(found.files, expected, `pure-Node find pattern=${JSON.stringify(pattern)}`);
				assert.equal(found.truncated, false);

				const grepped = await grepRepository(dir, { pattern: "needle", glob: pattern, limit: 50 });
				assert.equal(grepped.matches, expected.length, `pure-Node grep glob=${JSON.stringify(pattern)}`);
				assert.deepEqual(
					grepped.output.split("\n").map((line) => line.split(":")[0]),
					expected,
				);
			}
		});

		if (gitBin) {
			symlinkSync(gitBin, join(gitOnlyBin, "git"));
			await withEnvPath(gitOnlyBin, async () => {
				for (const { pattern, expected } of expectedByPattern) {
					const found = await findRepositoryFiles(dir, { pattern, limit: 50 });
					assert.deepEqual(found.files, expected, `git ls-files find pattern=${JSON.stringify(pattern)}`);
					assert.equal(found.truncated, false);
				}
			});
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(gitOnlyBin, { recursive: true, force: true });
	}
});
