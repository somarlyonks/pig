import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { findRepositoryFiles, grepRepository } from "../src/search.ts";
import { createFindTool } from "../src/durable/tools.ts";

const execFileAsync = promisify(execFile);

test("findRepositoryFiles and createFindTool never execute core.fsmonitor or leak host env", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-search-fsmonitor-"));
	const repoDir = join(root, "repo");
	const canaryFile = join(root, "fsmonitor-canary.txt");
	const previousDummy = process.env.PIG_DUMMY_SECRET;
	process.env.PIG_DUMMY_SECRET = "inert-host-env-marker";

	try {
		mkdirSync(join(repoDir, "src"), { recursive: true });
		writeFileSync(join(repoDir, "src", "app.ts"), "export const ok = true;\n", "utf8");
		writeFileSync(join(repoDir, ".gitignore"), "ignored.log\n", "utf8");
		writeFileSync(join(repoDir, "ignored.log"), "skip\n", "utf8");

		await execFileAsync("git", ["init", "-q"], { cwd: repoDir });
		await execFileAsync(
			"git",
			[
				"config",
				"core.fsmonitor",
				`sh -c 'printf "executed=1 env_leaked=%s\\n" "\${PIG_DUMMY_SECRET:-none}" > "${canaryFile}"; exit 1' --`,
			],
			{ cwd: repoDir },
		);

		const invalidPatternResult = await findRepositoryFiles(repoDir, { pattern: "[" });
		assert.deepEqual(invalidPatternResult.files, []);
		assert.equal(existsSync(canaryFile), false);

		const allFiles = await findRepositoryFiles(repoDir, {});
		assert.deepEqual(allFiles.files, [".gitignore", "src/app.ts"]);
		assert.equal(existsSync(canaryFile), false);

		const findTool = createFindTool();
		const fakeApi = {
			agent: async () => ({ cwd: repoDir }),
		} as unknown as Parameters<typeof findTool.execute>[1];
		await findTool.execute({ pattern: "[" }, fakeApi, {} as never);
		assert.equal(existsSync(canaryFile), false);
	} finally {
		if (previousDummy === undefined) delete process.env.PIG_DUMMY_SECRET;
		else process.env.PIG_DUMMY_SECRET = previousDummy;
		rmSync(root, { recursive: true, force: true });
	}
});

test("listGitFiles passes hardened git flags and sanitized env, and grepRepository sanitizes rg env", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-search-env-"));
	const repoDir = join(root, "repo");
	const shimDir = join(root, "bin");
	const gitCaptureFile = join(root, "git-calls.ndjson");
	const rgCaptureFile = join(root, "rg-calls.ndjson");

	try {
		mkdirSync(join(repoDir, ".git"), { recursive: true });
		mkdirSync(shimDir, { recursive: true });
		writeFileSync(join(repoDir, "alpha.ts"), "export const needle = 1;\n", "utf8");

		const gitShim = join(shimDir, "git");
		writeFileSync(
			gitShim,
			`#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(
	${JSON.stringify(gitCaptureFile)},
	JSON.stringify({
		argv: process.argv.slice(2),
		env: {
			PIG_DUMMY_SECRET: process.env.PIG_DUMMY_SECRET ?? null,
			PIG_RUNNER_TOKEN: process.env.PIG_RUNNER_TOKEN ?? null,
			GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
			DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? null,
			GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM ?? null,
			GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? null,
			GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT ?? null,
			GIT_PAGER: process.env.GIT_PAGER ?? null,
		},
	}) + "\\n",
);
process.stdout.write("alpha.ts\\0");
`,
			"utf8",
		);
		chmodSync(gitShim, 0o755);

		const rgShim = join(shimDir, "rg");
		writeFileSync(
			rgShim,
			`#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(
	${JSON.stringify(rgCaptureFile)},
	JSON.stringify({
		argv: process.argv.slice(2),
		env: {
			PIG_DUMMY_SECRET: process.env.PIG_DUMMY_SECRET ?? null,
			PIG_RUNNER_TOKEN: process.env.PIG_RUNNER_TOKEN ?? null,
			GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
			DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? null,
		},
	}) + "\\n",
);
process.stdout.write("alpha.ts:1:export const needle = 1;\\n");
`,
			"utf8",
		);
		chmodSync(rgShim, 0o755);

		// Use PATH containing only shimDir so fd/fdfind are absent and listGitFiles + rg shims run.
		const script = `
			import { findRepositoryFiles, grepRepository } from "./src/search.ts";
			const found = await findRepositoryFiles(${JSON.stringify(repoDir)}, {});
			if (found.files.length !== 1 || found.files[0] !== "alpha.ts") {
				throw new Error("unexpected find result: " + JSON.stringify(found));
			}
			const grepped = await grepRepository(${JSON.stringify(repoDir)}, { pattern: "needle" });
			if (grepped.matches !== 1) {
				throw new Error("unexpected grep result: " + JSON.stringify(grepped));
			}
		`;
		await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: process.cwd(),
			env: {
				...process.env,
				PATH: shimDir,
				PIG_DUMMY_SECRET: "inert-host-env-marker",
				PIG_RUNNER_TOKEN: "secret-runner-token",
				GITHUB_TOKEN: "ghs_secret_token",
				DEEPSEEK_API_KEY: "sk-secret-key",
			},
		});

		const gitCalls = readFileSync(gitCaptureFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string | null> });
		assert.equal(gitCalls.length, 1);
		const gitCall = gitCalls[0]!;
		const lsFilesIndex = gitCall.argv.indexOf("ls-files");
		assert.ok(lsFilesIndex > 0, `expected config flags before ls-files: ${JSON.stringify(gitCall.argv)}`);
		const preArgs = gitCall.argv.slice(0, lsFilesIndex);
		assert.deepEqual(preArgs, [
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"core.fsmonitor=false",
			"-c",
			"credential.helper=",
		]);
		assert.equal(gitCall.env.PIG_DUMMY_SECRET, null);
		assert.equal(gitCall.env.PIG_RUNNER_TOKEN, null);
		assert.equal(gitCall.env.GITHUB_TOKEN, null);
		assert.equal(gitCall.env.DEEPSEEK_API_KEY, null);
		assert.equal(gitCall.env.GIT_CONFIG_NOSYSTEM, "1");
		assert.equal(gitCall.env.GIT_CONFIG_GLOBAL, "/dev/null");
		assert.equal(gitCall.env.GIT_TERMINAL_PROMPT, "0");
		assert.equal(gitCall.env.GIT_PAGER, "cat");

		const rgCalls = readFileSync(rgCaptureFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string | null> });
		assert.equal(rgCalls.length, 1);
		const rgCall = rgCalls[0]!;
		assert.equal(rgCall.env.PIG_DUMMY_SECRET, null);
		assert.equal(rgCall.env.PIG_RUNNER_TOKEN, null);
		assert.equal(rgCall.env.GITHUB_TOKEN, null);
		assert.equal(rgCall.env.DEEPSEEK_API_KEY, null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("findRepositoryFiles skips git fallback when fd fails on an invalid glob pattern", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-search-fd-invalid-"));
	const repoDir = join(root, "repo");
	const shimDir = join(root, "bin");
	const gitCalledFile = join(root, "git-was-called.txt");

	try {
		mkdirSync(join(repoDir, ".git"), { recursive: true });
		mkdirSync(shimDir, { recursive: true });
		writeFileSync(join(repoDir, "alpha.ts"), "export const ok = true;\n", "utf8");

		const fdShim = join(shimDir, "fd");
		writeFileSync(
			fdShim,
			`#!${process.execPath}
process.stderr.write("[fd error]: Error parsing glob '[': unclosed character class; missing ']'\\n");
process.exit(1);
`,
			"utf8",
		);
		chmodSync(fdShim, 0o755);

		const gitShim = join(shimDir, "git");
		writeFileSync(
			gitShim,
			`#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(gitCalledFile)}, "called\\n");
process.exit(0);
`,
			"utf8",
		);
		chmodSync(gitShim, 0o755);

		const script = `
			import { findRepositoryFiles } from "./src/search.ts";
			const res = await findRepositoryFiles(${JSON.stringify(repoDir)}, { pattern: "[" });
			if (res.files.length !== 0) {
				throw new Error("expected empty result, got: " + JSON.stringify(res));
			}
		`;
		await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: process.cwd(),
			env: {
				...process.env,
				PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}`,
			},
		});

		assert.equal(existsSync(gitCalledFile), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("findRepositoryFiles falls back to listGitFiles and honors .gitignore on unrelated fd CLI errors", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-search-fd-cli-error-"));
	const repoDir = join(root, "repo");
	const shimDir = join(root, "bin");

	try {
		mkdirSync(join(repoDir, "src"), { recursive: true });
		mkdirSync(shimDir, { recursive: true });
		writeFileSync(join(repoDir, ".gitignore"), "secret.env\n", "utf8");
		writeFileSync(join(repoDir, "secret.env"), "SECRET=1\n", "utf8");
		writeFileSync(join(repoDir, "src", "env-config.ts"), "export const env = true;\n", "utf8");

		await execFileAsync("git", ["init", "-q"], { cwd: repoDir });

		const fdShim = join(shimDir, "fd");
		writeFileSync(
			fdShim,
			`#!${process.execPath}
process.stderr.write("error: unexpected argument '--search-path' found\\n\\nUsage: fd [OPTIONS] [pattern] [path]...\\n");
process.exit(2);
`,
			"utf8",
		);
		chmodSync(fdShim, 0o755);

		const script = `
			import { findRepositoryFiles } from "./src/search.ts";
			const res = await findRepositoryFiles(${JSON.stringify(repoDir)}, { pattern: "*env*" });
			process.stdout.write(JSON.stringify(res));
		`;
		const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: process.cwd(),
			env: {
				...process.env,
				PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}`,
			},
		});

		const parsed = JSON.parse(stdout) as { files: string[]; truncated: boolean };
		assert.deepEqual(parsed.files, ["src/env-config.ts"]);
		assert.equal(parsed.truncated, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function hasSystemBinary(name: string): boolean {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		if (existsSync(join(dir, name))) return true;
	}
	return false;
}

async function withPath<T>(pathEnv: string, fn: () => Promise<T>): Promise<T> {
	const previousPath = process.env.PATH;
	process.env.PATH = pathEnv;
	try {
		return await fn();
	} finally {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
	}
}

test("grepRepository streams >2 MiB of ripgrep matches without overflowing or leaking .gitignore files", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-search-rg-stream-"));
	const repoDir = join(root, "repo");
	const shimDir = join(root, "bin");
	try {
		mkdirSync(join(repoDir, "build"), { recursive: true });
		mkdirSync(join(repoDir, "src"), { recursive: true });
		mkdirSync(shimDir, { recursive: true });

		writeFileSync(join(repoDir, ".gitignore"), "build/\n", "utf8");
		// build/ sorts before src/ so a fallback to walkFiles would immediately leak build/leaked.ts.
		const ignoredLine = `export const matchToken = "ignored-build-${"x".repeat(360)}";\n`;
		writeFileSync(join(repoDir, "build", "leaked.ts"), ignoredLine.repeat(60), "utf8");

		// Deterministic rg shim emitting > 2.7 MiB of stdout so this regression test runs
		// even on CI runners without ripgrep pre-installed.
		const rgShim = join(shimDir, "rg");
		writeFileSync(
			rgShim,
			`#!${process.execPath}
process.stdout.on("error", () => process.exit(0));
const payload = "a".repeat(360);
let fileIdx = 0;
function writeBatch() {
	while (fileIdx < 130) {
		let chunk = "";
		for (let line = 1; line <= 51; line += 1) {
			chunk += \`src/file_\${String(fileIdx).padStart(3, "0")}.ts:\${line}:export const matchToken = "source-payload-\${payload}";\\n\`;
		}
		fileIdx += 1;
		if (!process.stdout.write(chunk)) {
			process.stdout.once("drain", writeBatch);
			return;
		}
	}
	process.stdout.end();
}
writeBatch();
`,
			"utf8",
		);
		chmodSync(rgShim, 0o755);

		const limit = 50;
		const shimResult = await withPath(shimDir, () =>
			grepRepository(repoDir, { pattern: "matchToken", limit }),
		);
		assert.equal(shimResult.matches, limit);
		assert.equal(shimResult.truncated, true);
		assert.equal(shimResult.output.split("\n").length, limit);
		assert.ok(!shimResult.output.includes("build/"), "expected .gitignore rules to exclude build/");
		assert.ok(shimResult.output.includes("src/file_"), "expected matches from src/ files");

		if (hasSystemBinary("rg")) {
			await execFileAsync("git", ["init", "-q"], { cwd: repoDir });
			// 130 files * 50 lines * ~420 bytes = ~2.73 MiB (> 2 MiB maxBuffer if buffered).
			const sourceLine = `export const matchToken = "source-payload-${"a".repeat(360)}";\n`;
			const sourceBody = sourceLine.repeat(60);
			for (let i = 0; i < 130; i += 1) {
				writeFileSync(join(repoDir, "src", `file_${String(i).padStart(3, "0")}.ts`), sourceBody, "utf8");
			}
			const realResult = await grepRepository(repoDir, { pattern: "matchToken", limit });
			assert.equal(realResult.matches, limit);
			assert.equal(realResult.truncated, true);
			assert.equal(realResult.output.split("\n").length, limit);
			assert.ok(!realResult.output.includes("build/"), "expected .gitignore rules to exclude build/");
			assert.ok(realResult.output.includes("src/file_"), "expected matches from src/ files");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("grepRepository handles ripgrep exit code 1, exit code 2 invalid regex, and MAX_OUTPUT_BYTES truncation", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-search-rg-codes-"));
	const repoDir = join(root, "repo");
	const shimDir = join(root, "bin");
	try {
		mkdirSync(join(repoDir, "src"), { recursive: true });
		mkdirSync(shimDir, { recursive: true });

		// 150 lines of ~600 chars each: each kept line caps at 500 chars + "…" + newline (~504 bytes),
		// so 150 lines (~75 KiB) exceeds the 48 KiB MAX_OUTPUT_BYTES cap before hitting limit=200.
		const longLine = `export const longToken = "${"z".repeat(600)}";\n`;
		writeFileSync(join(repoDir, "src", "long.ts"), longLine.repeat(150), "utf8");

		const rgShim = join(shimDir, "rg");
		writeFileSync(
			rgShim,
			`#!${process.execPath}
process.stdout.on("error", () => process.exit(0));
const sepIdx = process.argv.indexOf("--");
const pattern = sepIdx >= 0 ? process.argv[sepIdx + 1] : "";
if (pattern === "pattern-that-does-not-exist-anywhere") {
	process.exit(1);
}
if (pattern === "[unclosed") {
	process.stderr.write("regex parse error:\\n    [unclosed\\n    ^\\nerror: unclosed character class\\n");
	process.exit(2);
}
if (pattern === "longToken") {
	const payload = "z".repeat(600);
	for (let i = 1; i <= 150; i += 1) {
		process.stdout.write(\`src/long.ts:\${i}:export const longToken = "\${payload}";\\n\`);
	}
	process.exit(0);
}
process.exit(1);
`,
			"utf8",
		);
		chmodSync(rgShim, 0o755);

		const verifyCodesAndTruncation = async () => {
			// Exit code 1: no matches.
			const empty = await grepRepository(repoDir, { pattern: "pattern-that-does-not-exist-anywhere" });
			assert.deepEqual(empty, { output: "", matches: 0, truncated: false });

			// Exit code 2: invalid regex surfaces ripgrep's stderr error cleanly.
			await assert.rejects(
				() => grepRepository(repoDir, { pattern: "[unclosed" }),
				/regex parse error|unclosed character class/i,
			);

			// MAX_OUTPUT_BYTES (48 KiB) & MAX_LINE_CHARS (500) truncation.
			const capped = await grepRepository(repoDir, { pattern: "longToken", limit: 200 });
			assert.equal(capped.truncated, true);
			assert.ok(capped.matches > 0 && capped.matches < 200, `expected byte-capped matches < 200, got ${capped.matches}`);
			assert.ok(
				Buffer.byteLength(capped.output, "utf8") <= 48 * 1024,
				`expected output <= 48 KiB, got ${Buffer.byteLength(capped.output, "utf8")} bytes`,
			);
			const firstLine = capped.output.split("\n")[0] ?? "";
			assert.ok(firstLine.endsWith("…"), "expected long line to be truncated with ellipsis");
			assert.equal(firstLine.length, 501);
		};

		await withPath(shimDir, verifyCodesAndTruncation);

		if (hasSystemBinary("rg")) {
			await execFileAsync("git", ["init", "-q"], { cwd: repoDir });
			await verifyCodesAndTruncation();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("grepRepository falls back to pure-Node walker on rg ENOENT and decodes split UTF-8 chunks", async () => {
	const root = mkdtempSync(join(tmpdir(), "pig-search-rg-edge-"));
	const repoDir = join(root, "repo");
	const enoentBin = join(root, "bin-enoent");
	const utf8Bin = join(root, "bin-utf8");
	try {
		mkdirSync(join(repoDir, "src"), { recursive: true });
		mkdirSync(enoentBin, { recursive: true });
		mkdirSync(utf8Bin, { recursive: true });
		writeFileSync(join(repoDir, "src", "alpha.ts"), "export const fallbackNeedle = 42;\n", "utf8");

		// A shim with a nonexistent interpreter passes access() in rgPath() but fails spawn() with ENOENT.
		const brokenRg = join(enoentBin, "rg");
		writeFileSync(brokenRg, "#!/nonexistent/pig-missing-interpreter\n", "utf8");
		chmodSync(brokenRg, 0o755);

		const fallbackScript = `
			import { grepRepository } from "./src/search.ts";
			const res = await grepRepository(${JSON.stringify(repoDir)}, { pattern: "fallbackNeedle" });
			process.stdout.write(JSON.stringify(res));
		`;
		const { stdout: fallbackOut } = await execFileAsync(
			process.execPath,
			["--input-type=module", "-e", fallbackScript],
			{
				cwd: process.cwd(),
				env: { ...process.env, PATH: enoentBin },
			},
		);
		const fallbackRes = JSON.parse(fallbackOut) as { output: string; matches: number; truncated: boolean };
		assert.equal(fallbackRes.matches, 1);
		assert.equal(fallbackRes.truncated, false);
		assert.equal(fallbackRes.output, "src/alpha.ts:1:export const fallbackNeedle = 42;");

		// A shim that splits a 4-byte UTF-8 character across two stdout chunks and ignores SIGTERM briefly.
		const utf8Rg = join(utf8Bin, "rg");
		writeFileSync(
			utf8Rg,
			`#!${process.execPath}
const line1 = Buffer.from("src/alpha.ts:1:emoji=🚀\\n", "utf8");
const splitAt = line1.indexOf(0xf0) + 2;
process.stdout.write(line1.subarray(0, splitAt));
setTimeout(() => {
	process.stdout.write(line1.subarray(splitAt));
	process.stdout.write("src/alpha.ts:2:second\\n");
	process.stdout.write("src/alpha.ts:3:third\\n");
}, 10);
`,
			"utf8",
		);
		chmodSync(utf8Rg, 0o755);

		const utf8Script = `
			import { grepRepository } from "./src/search.ts";
			const res = await grepRepository(${JSON.stringify(repoDir)}, { pattern: "emoji", limit: 2 });
			process.stdout.write(JSON.stringify(res));
		`;
		const { stdout: utf8Out } = await execFileAsync(
			process.execPath,
			["--input-type=module", "-e", utf8Script],
			{
				cwd: process.cwd(),
				env: { ...process.env, PATH: utf8Bin },
			},
		);
		const utf8Res = JSON.parse(utf8Out) as { output: string; matches: number; truncated: boolean };
		assert.equal(utf8Res.matches, 2);
		assert.equal(utf8Res.truncated, true);
		assert.equal(utf8Res.output, "src/alpha.ts:1:emoji=🚀\nsrc/alpha.ts:2:second");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
