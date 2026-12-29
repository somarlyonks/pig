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
import { findRepositoryFiles } from "../src/search.ts";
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
			"core.fsmonitor=false",
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"core.pager=cat",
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
