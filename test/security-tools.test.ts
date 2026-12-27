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
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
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
import { buildFdArgs, findRepositoryFiles, grepRepository } from "../src/search.ts";
import { runGit } from "../src/git.ts";
import { generateIntentReply, resolveIntent } from "../src/agent/intent.ts";
import {
	buildBashSpawnSpec,
	buildScopedSpawnEnv,
	detectSystemdScopeSupport,
	sliceNameForRoot,
} from "../src/scopes.ts";
import { createFindTool, createReviewTools, createWorkTools } from "../src/durable/tools.ts";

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

test("scopes builds systemd-run wrapper on Linux and falls back cleanly elsewhere", async () => {
	assert.equal(await detectSystemdScopeSupport("/tmp/pig", { platform: "darwin" }), null);
	assert.equal(await detectSystemdScopeSupport("/tmp/pig", { platform: "win32" }), null);

	const fallback = buildBashSpawnSpec("echo hi", null);
	assert.deepEqual(fallback, { command: "/bin/bash", args: ["-lc", "echo hi"] });

	const slice = sliceNameForRoot("/var/lib/pig");
	assert.match(slice, /^app-pig-[0-9a-f]{8}\.slice$/);

	const scope = {
		systemdRun: "/usr/bin/systemd-run",
		envBin: "/usr/bin/env",
		bash: "/bin/bash",
		slice,
	};
	const scoped = buildBashSpawnSpec("echo hi", scope);
	assert.equal(scoped.command, "/usr/bin/systemd-run");
	assert.deepEqual(scoped.args, [
		"--user",
		"--scope",
		"--quiet",
		"--collect",
		`--slice=${slice}`,
		"--description=PiG agent bash command",
		"--",
		"/usr/bin/env",
		"-u",
		"XDG_RUNTIME_DIR",
		"-u",
		"DBUS_SESSION_BUS_ADDRESS",
		"/bin/bash",
		"-lc",
		"echo hi",
	]);

	// Forward only systemd bus vars to systemd-run itself, never host secrets.
	const scopedEnv = buildScopedSpawnEnv(
		{ PATH: "/usr/bin", CI: "1" },
		scope,
		{
			XDG_RUNTIME_DIR: "/run/user/1001",
			DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1001/bus",
			PIG_RUNNER_TOKEN: "must-not-leak",
		},
	);
	assert.equal(scopedEnv.XDG_RUNTIME_DIR, "/run/user/1001");
	assert.equal(scopedEnv.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1001/bus");
	assert.equal(scopedEnv.PIG_RUNNER_TOKEN, undefined);
	assert.equal(
		buildScopedSpawnEnv({ PATH: "/usr/bin" }, null, { XDG_RUNTIME_DIR: "/run/user/1001" })
			.XDG_RUNTIME_DIR,
		undefined,
	);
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
