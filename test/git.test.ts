import { test } from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CheckoutPathError } from "../src/checkout-path.ts";
import {
	assertSafeGitRef,
	branchSlug,
	checkoutFromMirror,
	commitAll,
	GitError,
	listChangedPaths,
	repositoryUrl,
	resetLocalGitConfig,
	revertWorkflowChanges,
	runGit,
	sanitizeCommitMessage,
	syncRepoMirror,
	withGitAskpass,
	withMirrorLock,
} from "../src/git.ts";

function temporaryDirectory(): string {
	return mkdtempSync(join(tmpdir(), "pig-git-"));
}

test("lists tracked modifications and untracked files", async () => {
	const directory = temporaryDirectory();
	try {
		await runGit(["init", "-q"], { cwd: directory });
		await runGit(["config", "user.email", "test@example.com"], { cwd: directory });
		await runGit(["config", "user.name", "Test"], { cwd: directory });
		writeFileSync(join(directory, "tracked.txt"), "one\n");
		await runGit(["add", "tracked.txt"], { cwd: directory });
		await runGit(["commit", "-q", "-m", "initial"], { cwd: directory });
		assert.deepEqual(await listChangedPaths(directory), []);

		writeFileSync(join(directory, "tracked.txt"), "two\n");
		writeFileSync(join(directory, "new.txt"), "new\n");
		assert.deepEqual(await listChangedPaths(directory), ["new.txt", "tracked.txt"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("resets agent-controlled Git configuration", async () => {
	const directory = temporaryDirectory();
	try {
		await runGit(["init", "-q"], { cwd: directory });
		writeFileSync(
			join(directory, ".git", "config"),
			'[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://evil.example/repo.git\n[credential]\n\thelper = "!steal"\n',
		);
		resetLocalGitConfig(directory, "acme/app");
		const config = readFileSync(join(directory, ".git", "config"), "utf8");
		assert.match(config, /url = https:\/\/github\.com\/acme\/app\.git/);
		assert.doesNotMatch(config, /evil\.example/);
		assert.doesNotMatch(config, /steal/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("resetLocalGitConfig rejects symlinked .git/config targeting an existing external file", async () => {
	const root = temporaryDirectory();
	try {
		const repoDir = join(root, "repo");
		const externalCanary = join(root, "canary.ini");
		mkdirSync(repoDir);
		await runGit(["init", "-q"], { cwd: repoDir });
		writeFileSync(externalCanary, "[canary]\n\tuntouched = true\n");

		unlinkSync(join(repoDir, ".git", "config"));
		symlinkSync(externalCanary, join(repoDir, ".git", "config"));

		assert.throws(
			() => resetLocalGitConfig(repoDir, "acme/app"),
			/symbolic link/,
		);
		assert.equal(readFileSync(externalCanary, "utf8"), "[canary]\n\tuntouched = true\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resetLocalGitConfig rejects dangling symlinked .git/config without creating external target", async () => {
	const root = temporaryDirectory();
	try {
		const repoDir = join(root, "repo");
		const missingCanary = join(root, "dangling-target.ini");
		mkdirSync(repoDir);
		await runGit(["init", "-q"], { cwd: repoDir });

		unlinkSync(join(repoDir, ".git", "config"));
		symlinkSync(missingCanary, join(repoDir, ".git", "config"));

		assert.throws(
			() => resetLocalGitConfig(repoDir, "acme/app"),
			/symbolic link/,
		);
		assert.equal(existsSync(missingCanary), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resetLocalGitConfig rejects symlinked .git directory", () => {
	const root = temporaryDirectory();
	try {
		const repoDir = join(root, "repo");
		const externalDir = join(root, "external-git");
		const externalConfig = join(externalDir, "config");
		mkdirSync(repoDir);
		mkdirSync(externalDir);
		writeFileSync(externalConfig, "[external]\n\tuntouched = true\n");
		symlinkSync(externalDir, join(repoDir, ".git"));

		assert.throws(
			() => resetLocalGitConfig(repoDir, "acme/app"),
			/\.git is a symbolic link/,
		);
		assert.equal(readFileSync(externalConfig, "utf8"), "[external]\n\tuntouched = true\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resetLocalGitConfig rejects hard-linked .git/config without overwriting or truncating external target", async () => {
	const root = temporaryDirectory();
	try {
		const repoDir = join(root, "repo");
		const externalCanary = join(root, "hardlink-canary.ini");
		mkdirSync(repoDir);
		await runGit(["init", "-q"], { cwd: repoDir });
		const canaryContent = "[canary]\n\tuntouched = true\n\tpadding = keep-all-bytes-intact\n";
		writeFileSync(externalCanary, canaryContent);

		unlinkSync(join(repoDir, ".git", "config"));
		linkSync(externalCanary, join(repoDir, ".git", "config"));

		assert.throws(
			() => resetLocalGitConfig(repoDir, "acme/app"),
			/hard-linked/,
		);
		assert.equal(readFileSync(externalCanary, "utf8"), canaryContent);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resetLocalGitConfig recreates missing .git/config and rejects non-regular targets", async () => {
	const root = temporaryDirectory();
	try {
		const repoDir = join(root, "repo");
		mkdirSync(repoDir);
		await runGit(["init", "-q"], { cwd: repoDir });

		// Missing .git/config is recreated safely as a regular file.
		unlinkSync(join(repoDir, ".git", "config"));
		resetLocalGitConfig(repoDir, "acme/app");
		const configPath = join(repoDir, ".git", "config");
		assert.equal(lstatSync(configPath).isFile(), true);
		assert.match(readFileSync(configPath, "utf8"), /url = https:\/\/github\.com\/acme\/app\.git/);

		// Directory at .git/config is rejected cleanly.
		unlinkSync(configPath);
		mkdirSync(configPath);
		assert.throws(
			() => resetLocalGitConfig(repoDir, "acme/app"),
			/not a regular file/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("creates and removes a short-lived askpass script", async () => {
	let scriptPath = "";
	const result = await withGitAskpass(async (askpassPath) => {
		scriptPath = askpassPath;
		assert.equal(existsSync(askpassPath), true);
		return readFileSync(askpassPath, "utf8");
	});
	assert.match(result, /PIG_GIT_TOKEN/);
	assert.equal(existsSync(scriptPath), false);
});

test("reverts and removes workflow file changes", async () => {
	const directory = temporaryDirectory();
	try {
		await runGit(["init", "-q"], { cwd: directory });
		await runGit(["config", "user.email", "test@example.com"], { cwd: directory });
		await runGit(["config", "user.name", "Test"], { cwd: directory });
		mkdirSync(join(directory, ".github", "workflows"), { recursive: true });
		writeFileSync(join(directory, ".github", "workflows", "ci.yml"), "name: CI\n");
		writeFileSync(join(directory, "app.txt"), "app\n");
		await runGit(["add", "-A"], { cwd: directory });
		await runGit(["commit", "-q", "-m", "initial"], { cwd: directory });

		writeFileSync(join(directory, ".github", "workflows", "ci.yml"), "name: Hacked\n");
		writeFileSync(join(directory, ".github", "workflows", "new.yml"), "name: New\n");
		writeFileSync(join(directory, "app.txt"), "changed\n");

		const changed = await listChangedPaths(directory);
		const guard = await revertWorkflowChanges(directory, changed);
		assert.deepEqual(guard.reverted.sort(), [
			".github/workflows/ci.yml",
			".github/workflows/new.yml",
		]);
		assert.equal(readFileSync(join(directory, ".github", "workflows", "ci.yml"), "utf8"), "name: CI\n");
		assert.equal(existsSync(join(directory, ".github", "workflows", "new.yml")), false);
		assert.deepEqual(await listChangedPaths(directory), ["app.txt"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("revertWorkflowChanges rejects symlinked .github/workflows without deleting external files", async () => {
	const root = temporaryDirectory();
	try {
		const repoDir = join(root, "repo");
		const outsideDir = join(root, "outside");
		const canaryPath = join(outsideDir, "canary.txt");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });
		writeFileSync(canaryPath, "keep-me\n");

		await runGit(["init", "-q"], { cwd: repoDir });
		await runGit(["config", "user.email", "test@example.com"], { cwd: repoDir });
		await runGit(["config", "user.name", "Test"], { cwd: repoDir });
		writeFileSync(join(repoDir, "README.md"), "hello\n");
		await runGit(["add", "README.md"], { cwd: repoDir });
		await runGit(["commit", "-q", "-m", "initial"], { cwd: repoDir });

		const emptyBlob = (
			await runGit(["hash-object", "-w", "/dev/null"], { cwd: repoDir })
		).stdout.trim();
		await runGit(
			["update-index", "--add", "--cacheinfo", `100644,${emptyBlob},.github/workflows/canary.txt`],
			{ cwd: repoDir },
		);
		await runGit(["update-index", "--assume-unchanged", ".github/workflows/canary.txt"], {
			cwd: repoDir,
		});
		mkdirSync(join(repoDir, ".github"), { recursive: true });
		symlinkSync(outsideDir, join(repoDir, ".github", "workflows"));

		const changed = await listChangedPaths(repoDir);
		await assert.rejects(
			() => revertWorkflowChanges(repoDir, changed),
			(error: unknown) =>
				error instanceof CheckoutPathError && /symbolic link/.test(error.message),
		);
		assert.equal(existsSync(canaryPath), true);
		assert.equal(readFileSync(canaryPath, "utf8"), "keep-me\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("revertWorkflowChanges rejects symlinked .github without deleting external files", async () => {
	const root = temporaryDirectory();
	try {
		const repoDir = join(root, "repo");
		const outsideDir = join(root, "outside");
		const canaryPath = join(outsideDir, "workflows", "canary.txt");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(join(outsideDir, "workflows"), { recursive: true });
		writeFileSync(canaryPath, "keep-nested\n");

		await runGit(["init", "-q"], { cwd: repoDir });
		await runGit(["config", "user.email", "test@example.com"], { cwd: repoDir });
		await runGit(["config", "user.name", "Test"], { cwd: repoDir });
		writeFileSync(join(repoDir, "README.md"), "hello\n");
		await runGit(["add", "README.md"], { cwd: repoDir });
		await runGit(["commit", "-q", "-m", "initial"], { cwd: repoDir });

		const emptyBlob = (
			await runGit(["hash-object", "-w", "/dev/null"], { cwd: repoDir })
		).stdout.trim();
		await runGit(
			["update-index", "--add", "--cacheinfo", `100644,${emptyBlob},.github/workflows/canary.txt`],
			{ cwd: repoDir },
		);
		await runGit(["update-index", "--assume-unchanged", ".github/workflows/canary.txt"], {
			cwd: repoDir,
		});
		symlinkSync(outsideDir, join(repoDir, ".github"));

		const changed = await listChangedPaths(repoDir);
		await assert.rejects(
			() => revertWorkflowChanges(repoDir, changed),
			(error: unknown) =>
				error instanceof CheckoutPathError && /symbolic link/.test(error.message),
		);
		assert.equal(existsSync(canaryPath), true);
		assert.equal(readFileSync(canaryPath, "utf8"), "keep-nested\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("revertWorkflowChanges unlinks final-component workflow symlinks without touching targets and tolerates missing files", async () => {
	const root = temporaryDirectory();
	try {
		const repoDir = join(root, "repo");
		const externalCanary = join(root, "external.yml");
		mkdirSync(join(repoDir, ".github", "workflows"), { recursive: true });
		writeFileSync(externalCanary, "name: External\n");

		await runGit(["init", "-q"], { cwd: repoDir });
		await runGit(["config", "user.email", "test@example.com"], { cwd: repoDir });
		await runGit(["config", "user.name", "Test"], { cwd: repoDir });
		writeFileSync(join(repoDir, "README.md"), "hello\n");
		await runGit(["add", "README.md"], { cwd: repoDir });
		await runGit(["commit", "-q", "-m", "initial"], { cwd: repoDir });

		const workflowLink = join(repoDir, ".github", "workflows", "link.yml");
		symlinkSync(externalCanary, workflowLink);

		const emptyBlob = (
			await runGit(["hash-object", "-w", "/dev/null"], { cwd: repoDir })
		).stdout.trim();
		await runGit(
			[
				"update-index",
				"--add",
				"--cacheinfo",
				`100644,${emptyBlob},.github/workflows/missing.yml`,
			],
			{ cwd: repoDir },
		);
		await runGit(["update-index", "--assume-unchanged", ".github/workflows/missing.yml"], {
			cwd: repoDir,
		});

		const changed = await listChangedPaths(repoDir);
		const guard = await revertWorkflowChanges(repoDir, changed);
		assert.deepEqual(guard.reverted.sort(), [
			".github/workflows/link.yml",
			".github/workflows/missing.yml",
		]);
		assert.throws(() => lstatSync(workflowLink), { code: "ENOENT" });
		assert.equal(readFileSync(externalCanary, "utf8"), "name: External\n");
		assert.deepEqual(await listChangedPaths(repoDir), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("commits all changes and returns null for an empty tree", async () => {
	const directory = temporaryDirectory();
	try {
		await runGit(["init", "-q"], { cwd: directory });
		assert.equal(
			await commitAll({ cwd: directory, message: "nothing", name: "PiG", email: "pig@example.com" }),
			null,
		);
		writeFileSync(join(directory, "file.txt"), "content\n");
		const sha = await commitAll({
			cwd: directory,
			message: "feat: add file",
			name: "PiG",
			email: "pig@example.com",
		});
		assert.match(sha ?? "", /^[0-9a-f]{40}$/);
		const log = await runGit(["log", "-1", "--format=%s%n%an"], { cwd: directory });
		assert.equal(log.stdout.trim(), "feat: add file\nPiG");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("rejects unsafe references and normalizes helpers", () => {
	assertSafeGitRef("refs/heads/pig/feature");
	assertSafeGitRef("pull/1/head");
	for (const ref of ["-x", "a..b", "a b", "a@{1}", "a~1", "a:b", "a?b", "a*b", "a[b", "a^b", "a\\b"]) {
		assert.throws(() => assertSafeGitRef(ref), new RegExp("Unsafe git reference"));
	}
	assert.equal(branchSlug("Fix the Parser!!"), "fix-the-parser");
	assert.equal(branchSlug("😀"), "task");
	assert.equal(sanitizeCommitMessage("  fix:  handle empty input\n\nmore ", "fallback"), "fix: handle empty input");
	assert.equal(sanitizeCommitMessage("", "fallback message"), "fallback message");
	assert.equal(sanitizeCommitMessage("", ""), "PiG: apply requested changes");
	assert.equal(sanitizeCommitMessage("a".repeat(100), "fallback").length, 72);
});

test("runGit does not inherit application secrets", async () => {
	const directory = temporaryDirectory();
	const previous = process.env.PIG_WEBHOOK_SECRET;
	process.env.PIG_WEBHOOK_SECRET = "do-not-leak";
	try {
		await runGit(["init", "-q"], { cwd: directory });
		const result = await runGit(
			["-c", "alias.leak-env=!f() { echo \"$PIG_WEBHOOK_SECRET\"; }; f", "leak-env"],
			{ cwd: directory },
		);
		assert.equal(result.stdout.trim(), "");
	} finally {
		if (previous === undefined) delete process.env.PIG_WEBHOOK_SECRET;
		else process.env.PIG_WEBHOOK_SECRET = previous;
		rmSync(directory, { recursive: true, force: true });
	}
});

test("runGit disables repository core.fsmonitor", async () => {
	const directory = temporaryDirectory();
	const canaryFile = join(directory, "fsmonitor-canary.txt");
	try {
		await runGit(["init", "-q"], { cwd: directory });
		writeFileSync(join(directory, "file.txt"), "hello\n");
		await runGit(
			[
				"config",
				"core.fsmonitor",
				`sh -c 'printf "executed=1\\n" > "${canaryFile}"; exit 1' --`,
			],
			{ cwd: directory },
		);
		const listed = await runGit(["ls-files", "--others", "--exclude-standard"], { cwd: directory });
		assert.equal(listed.stdout.trim(), "file.txt");
		assert.equal(existsSync(canaryFile), false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

interface RemoteFixture {
	remoteDir: string;
	mainSha: string;
	prSha: string;
	plusSha: string;
	atSha: string;
}

async function createRemoteFixture(rootDir: string): Promise<RemoteFixture> {
	const remoteDir = join(rootDir, "remote.git");
	const seedDir = join(rootDir, "seed");
	mkdirSync(remoteDir, { recursive: true });
	mkdirSync(seedDir, { recursive: true });
	await runGit(["init", "--bare", "-q"], { cwd: remoteDir });
	await runGit(["init", "-q", "-b", "main"], { cwd: seedDir });
	await runGit(["config", "user.email", "test@example.com"], { cwd: seedDir });
	await runGit(["config", "user.name", "Test"], { cwd: seedDir });

	writeFileSync(join(seedDir, "base.txt"), "base\n");
	await runGit(["add", "base.txt"], { cwd: seedDir });
	await runGit(["commit", "-q", "-m", "base"], { cwd: seedDir });
	const mainSha = (await runGit(["rev-parse", "HEAD"], { cwd: seedDir })).stdout.trim();
	await runGit(["push", "-q", remoteDir, "HEAD:refs/heads/main"], { cwd: seedDir });

	writeFileSync(join(seedDir, "pr.txt"), "pr change\n");
	await runGit(["add", "pr.txt"], { cwd: seedDir });
	await runGit(["commit", "-q", "-m", "pr commit"], { cwd: seedDir });
	const prSha = (await runGit(["rev-parse", "HEAD"], { cwd: seedDir })).stdout.trim();
	await runGit(["push", "-q", remoteDir, "HEAD:refs/pull/7/head"], { cwd: seedDir });

	await runGit(["checkout", "-q", mainSha], { cwd: seedDir });
	writeFileSync(join(seedDir, "plus.txt"), "plus\n");
	await runGit(["add", "plus.txt"], { cwd: seedDir });
	await runGit(["commit", "-q", "-m", "feature plus"], { cwd: seedDir });
	const plusSha = (await runGit(["rev-parse", "HEAD"], { cwd: seedDir })).stdout.trim();
	await runGit(["push", "-q", remoteDir, "HEAD:refs/heads/feature+a"], { cwd: seedDir });

	await runGit(["checkout", "-q", mainSha], { cwd: seedDir });
	writeFileSync(join(seedDir, "at.txt"), "at\n");
	await runGit(["add", "at.txt"], { cwd: seedDir });
	await runGit(["commit", "-q", "-m", "feature at"], { cwd: seedDir });
	const atSha = (await runGit(["rev-parse", "HEAD"], { cwd: seedDir })).stdout.trim();
	await runGit(["push", "-q", remoteDir, "HEAD:refs/heads/feature@a"], { cwd: seedDir });

	return { remoteDir, mainSha, prSha, plusSha, atSha };
}

function findRealGitPath(): string {
	for (const entry of (process.env.PATH ?? "").split(":")) {
		if (!entry) continue;
		const candidate = join(entry, "git");
		if (existsSync(candidate)) {
			return candidate;
		}
	}
	return "/usr/bin/git";
}

async function withGitFetchRecorder<T>(
	operation: (readFetches: () => string[]) => Promise<T>,
): Promise<T> {
	const shimDir = temporaryDirectory();
	const logPath = join(shimDir, "fetches.log");
	const gitWrapper = join(shimDir, "git");
	const realGit = findRealGitPath();
	writeFileSync(
		gitWrapper,
		`#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    printf '%s\\n' "$*" >> '${logPath}'
    break
  fi
done
exec '${realGit}' "$@"
`,
		{ mode: 0o755 },
	);
	const previousPath = process.env.PATH;
	process.env.PATH = `${shimDir}:${previousPath ?? ""}`;
	try {
		return await operation(() => {
			if (!existsSync(logPath)) return [];
			return readFileSync(logPath, "utf8")
				.split("\n")
				.filter((line) => line.length > 0);
		});
	} finally {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		rmSync(shimDir, { recursive: true, force: true });
	}
}

test("syncRepoMirror batches multiple refs into one git fetch and works with checkoutFromMirror", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const checkoutDir = join(rootDir, "checkout");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		const fetches = await withGitFetchRecorder(async (readFetches) => {
			await syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: ["main", "refs/pull/7/head"],
				auth,
			});
			return readFetches();
		});

		assert.equal(fetches.length, 1);
		assert.match(fetches[0] ?? "", /main:refs\/pig-mirror\/main/);
		assert.match(fetches[0] ?? "", /refs\/pull\/7\/head:refs\/pull\/7\/head/);

		await checkoutFromMirror({
			mirrorDir,
			dir: checkoutDir,
			fullName: "acme/app",
			ref: "refs/pull/7/head",
			extraRefs: ["main"],
			detached: true,
			remoteUrl: fixture.remoteDir,
		});

		assert.equal(readFileSync(join(checkoutDir, "pr.txt"), "utf8"), "pr change\n");
		assert.equal(
			(await runGit(["rev-parse", "HEAD"], { cwd: checkoutDir })).stdout.trim(),
			fixture.prSha,
		);
		assert.equal(
			(await runGit(["rev-parse", "refs/remotes/origin/main"], { cwd: checkoutDir })).stdout.trim(),
			fixture.mainSha,
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("syncRepoMirror skips fetching for empty refs and deduplicates repeated refs", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		await withGitFetchRecorder(async (readFetches) => {
			await syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: [],
				auth,
			});
			assert.equal(existsSync(join(mirrorDir, "HEAD")), true);
			assert.deepEqual(readFetches(), []);

			await syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: ["main", "main"],
				auth,
			});
			const fetches = readFetches();
			assert.equal(fetches.length, 1);
			const matches = (fetches[0] ?? "").match(/main:refs\/pig-mirror\/main/g) ?? [];
			assert.equal(matches.length, 1);
		});
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("syncRepoMirror runs sequential fetches when distinct refs normalize to the same targetRef", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		const fetches = await withGitFetchRecorder(async (readFetches) => {
			await syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: ["feature+a", "feature@a"],
				auth,
			});
			return readFetches();
		});

		assert.equal(fetches.length, 2);
		assert.equal(
			(await runGit(["rev-parse", "refs/pig-mirror/feature_a"], { cwd: mirrorDir })).stdout.trim(),
			fixture.atSha,
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("syncRepoMirror falls back to sequential fetches on single-ref failure and preserves partial updates", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		await assert.rejects(
			() =>
				syncRepoMirror({
					mirrorDir,
					remoteUrl: fixture.remoteDir,
					refs: ["main", "refs/pull/999/head"],
					auth,
				}),
			(error: unknown) => error instanceof GitError,
		);

		assert.equal(
			(await runGit(["rev-parse", "refs/pig-mirror/main"], { cwd: mirrorDir })).stdout.trim(),
			fixture.mainSha,
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("withMirrorLock rejects immediately when aborted while queued and cleans up lock state", async () => {
	const rootDir = temporaryDirectory();
	try {
		const mirrorDir = join(rootDir, "mirror.git");

		// Already-aborted signal rejects immediately without running the operation.
		const preAborted = new AbortController();
		preAborted.abort();
		let preAbortedRan = false;
		await assert.rejects(
			() =>
				withMirrorLock(
					mirrorDir,
					async () => {
						preAbortedRan = true;
					},
					preAborted.signal,
				),
			{ name: "AbortError" },
		);
		assert.equal(preAbortedRan, false);

		let releaseFirst!: () => void;
		const firstEntered = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let finishFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			finishFirst = resolve;
		});

		const order: string[] = [];
		const first = withMirrorLock(mirrorDir, async () => {
			order.push("first-start");
			releaseFirst();
			await firstGate;
			order.push("first-end");
			return "first";
		});
		await firstEntered;

		const waiterController = new AbortController();
		let abortedWaiterRan = false;
		const second = withMirrorLock(
			mirrorDir,
			async () => {
				abortedWaiterRan = true;
				return "second";
			},
			waiterController.signal,
		);

		const third = withMirrorLock(mirrorDir, async () => {
			order.push("third");
			return "third";
		});

		// Abort the queued waiter while the first holder is still running; it must reject before first finishes.
		waiterController.abort();
		await assert.rejects(() => second, { name: "AbortError" });
		assert.equal(abortedWaiterRan, false);
		assert.deepEqual(order, ["first-start"]);

		finishFirst();
		assert.equal(await first, "first");
		assert.equal(await third, "third");
		assert.deepEqual(order, ["first-start", "first-end", "third"]);

		// Subsequent acquisition on the same directory succeeds cleanly after post-abort cleanup.
		const fourth = await withMirrorLock(mirrorDir, async () => "fourth");
		assert.equal(fourth, "fourth");
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("withMirrorLock hands off lock when abort races with holder release and unblocks syncRepoMirror", async () => {
	const rootDir = temporaryDirectory();
	try {
		const mirrorDir = join(rootDir, "mirror.git");
		let enteredFirst!: () => void;
		const firstReady = new Promise<void>((resolve) => {
			enteredFirst = resolve;
		});
		let finishFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			finishFirst = resolve;
		});

		const first = withMirrorLock(mirrorDir, async () => {
			enteredFirst();
			await firstGate;
		});
		await firstReady;

		const raceController = new AbortController();
		let racedWaiterRan = false;
		const second = withMirrorLock(
			mirrorDir,
			async () => {
				racedWaiterRan = true;
			},
			raceController.signal,
		);

		const syncController = new AbortController();
		const queuedSync = syncRepoMirror({
			mirrorDir,
			remoteUrl: join(rootDir, "missing.git"),
			refs: ["main"],
			auth: { token: "unused", askpassPath: "/bin/true" },
			signal: syncController.signal,
		});

		const third = withMirrorLock(mirrorDir, async () => "third-ok");

		// Abort queued syncRepoMirror while first holder is active; it exits immediately without running git.
		syncController.abort();
		await assert.rejects(() => queuedSync, { name: "AbortError" });

		// Release first holder and abort second in the same turn before first's continuation runs.
		finishFirst();
		raceController.abort();

		await first;
		await assert.rejects(() => second, { name: "AbortError" });
		assert.equal(racedWaiterRan, false);
		assert.equal(await third, "third-ok");
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

async function withGitShim<T>(
	scriptBody: (realGit: string, shimDir: string) => string,
	operation: (shimDir: string) => Promise<T>,
): Promise<T> {
	const shimDir = temporaryDirectory();
	const gitWrapper = join(shimDir, "git");
	const realGit = findRealGitPath();
	writeFileSync(gitWrapper, scriptBody(realGit, shimDir), { mode: 0o755 });
	const previousPath = process.env.PATH;
	process.env.PATH = `${shimDir}:${previousPath ?? ""}`;
	try {
		return await operation(shimDir);
	} finally {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		rmSync(shimDir, { recursive: true, force: true });
	}
}

test("checkoutFromMirror supports detached PR refs, localBranch work checkouts, origin URL config, and cleans unrelated mirror refs", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		await syncRepoMirror({
			mirrorDir,
			remoteUrl: fixture.remoteDir,
			refs: ["main", "refs/pull/7/head"],
			auth,
		});
		// Seed an unrelated refs/heads/* branch in the mirror so git clone copies it and checkoutFromMirror must clean it.
		await runGit(["update-ref", "refs/heads/unrelated", fixture.mainSha], { cwd: mirrorDir });
		await runGit(["symbolic-ref", "HEAD", "refs/heads/unrelated"], { cwd: mirrorDir });

		const reviewDir = join(rootDir, "review-checkout");
		await checkoutFromMirror({
			mirrorDir,
			dir: reviewDir,
			fullName: "acme/app",
			ref: "refs/pull/7/head",
			extraRefs: ["main"],
			detached: true,
			remoteUrl: fixture.remoteDir,
		});

		assert.equal(
			(await runGit(["rev-parse", "HEAD"], { cwd: reviewDir })).stdout.trim(),
			fixture.prSha,
		);
		assert.equal(
			(await runGit(["symbolic-ref", "--short", "HEAD"], { cwd: reviewDir, allowFailure: true })).code !== 0,
			true,
		);
		assert.equal(
			(await runGit(["rev-parse", "refs/remotes/origin/main"], { cwd: reviewDir })).stdout.trim(),
			fixture.mainSha,
		);
		assert.equal(
			(await runGit(["remote", "get-url", "origin"], { cwd: reviewDir })).stdout.trim(),
			fixture.remoteDir,
		);
		const reviewRefs = (await runGit(["for-each-ref", "--format=%(refname)"], { cwd: reviewDir })).stdout
			.trim()
			.split("\n")
			.filter(Boolean);
		assert.deepEqual(reviewRefs, ["refs/remotes/origin/main"]);
		assert.match(readFileSync(join(reviewDir, ".git", "info", "exclude"), "utf8"), /\.pig\//);

		const workDir = join(rootDir, "work-checkout");
		await checkoutFromMirror({
			mirrorDir,
			dir: workDir,
			fullName: "acme/app",
			ref: "main",
			detached: false,
			localBranch: "pig/fix-parser",
		});

		assert.equal(
			(await runGit(["rev-parse", "HEAD"], { cwd: workDir })).stdout.trim(),
			fixture.mainSha,
		);
		assert.equal(
			(await runGit(["symbolic-ref", "--short", "HEAD"], { cwd: workDir })).stdout.trim(),
			"pig/fix-parser",
		);
		assert.equal(
			(await runGit(["remote", "get-url", "origin"], { cwd: workDir })).stdout.trim(),
			repositoryUrl("acme/app"),
		);
		const workRefs = (await runGit(["for-each-ref", "--format=%(refname)"], { cwd: workDir })).stdout
			.trim()
			.split("\n")
			.filter(Boolean);
		assert.deepEqual(workRefs, ["refs/heads/pig/fix-parser"]);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

function collectFileInodes(dir: string): Map<string, number> {
	const result = new Map<string, number>();
	const walk = (currentDir: string): void => {
		for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
			const fullPath = join(currentDir, entry.name);
			if (entry.isDirectory()) {
				walk(fullPath);
			} else if (entry.isFile()) {
				result.set(fullPath, statSync(fullPath).ino);
			}
		}
	};
	if (existsSync(dir)) {
		walk(dir);
	}
	return result;
}

test("checkoutFromMirror hardlinks mirror packfiles for detached checkouts only and isolates work checkouts", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const reviewDir = join(rootDir, "review-checkout");
		const workDir = join(rootDir, "work-checkout");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		await syncRepoMirror({
			mirrorDir,
			remoteUrl: fixture.remoteDir,
			refs: ["main", "refs/pull/7/head"],
			auth,
		});
		await runGit(["repack", "-adq"], { cwd: mirrorDir });

		// 1. Detached (review) checkout hardlinks mirror packfiles without alternates.
		await checkoutFromMirror({
			mirrorDir,
			dir: reviewDir,
			fullName: "acme/app",
			ref: "refs/pull/7/head",
			extraRefs: ["main"],
			detached: true,
			remoteUrl: fixture.remoteDir,
		});

		assert.equal(existsSync(join(reviewDir, ".git", "objects", "info", "alternates")), false);

		const mirrorPackDir = join(mirrorDir, "objects", "pack");
		const reviewPackDir = join(reviewDir, ".git", "objects", "pack");
		const mirrorPacks = readdirSync(mirrorPackDir).filter((file) => file.endsWith(".pack"));
		const reviewPacks = readdirSync(reviewPackDir).filter((file) => file.endsWith(".pack"));
		assert.ok(mirrorPacks.length > 0, "expected at least one packfile in mirror");
		assert.deepEqual(reviewPacks.sort(), mirrorPacks.sort());
		for (const packFile of mirrorPacks) {
			assert.equal(
				statSync(join(reviewPackDir, packFile)).ino,
				statSync(join(mirrorPackDir, packFile)).ino,
			);
		}

		// 2. Non-detached (work) checkout must not share any object inodes with mirrorDir.
		await checkoutFromMirror({
			mirrorDir,
			dir: workDir,
			fullName: "acme/app",
			ref: "main",
			detached: false,
			localBranch: "pig/isolated-work",
			remoteUrl: fixture.remoteDir,
		});

		assert.equal(existsSync(join(workDir, ".git", "objects", "info", "alternates")), false);
		const mirrorObjectInodes = new Set(collectFileInodes(join(mirrorDir, "objects")).values());
		const workObjects = collectFileInodes(join(workDir, ".git", "objects"));
		assert.ok(workObjects.size > 0, "expected git objects in work checkout");
		for (const [objectPath, inode] of workObjects) {
			assert.equal(
				mirrorObjectInodes.has(inode),
				false,
				`work checkout object ${objectPath} must not share an inode with mirrorDir`,
			);
		}
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("checkoutFromMirror preserves pre-existing files in options.dir", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const checkoutDir = join(rootDir, "existing-checkout");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		await syncRepoMirror({
			mirrorDir,
			remoteUrl: fixture.remoteDir,
			refs: ["main", "refs/pull/7/head"],
			auth,
		});

		mkdirSync(checkoutDir, { recursive: true });
		const preservedPath = join(checkoutDir, "preexisting.txt");
		writeFileSync(preservedPath, "keep this file\n");

		await checkoutFromMirror({
			mirrorDir,
			dir: checkoutDir,
			fullName: "acme/app",
			ref: "refs/pull/7/head",
			extraRefs: ["main"],
			detached: true,
			remoteUrl: fixture.remoteDir,
		});

		assert.equal(readFileSync(preservedPath, "utf8"), "keep this file\n");
		assert.equal(
			(await runGit(["rev-parse", "HEAD"], { cwd: checkoutDir })).stdout.trim(),
			fixture.prSha,
		);
		assert.equal(
			(await runGit(["rev-parse", "refs/remotes/origin/main"], { cwd: checkoutDir })).stdout.trim(),
			fixture.mainSha,
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("checkoutFromMirror fetches only missing refspecs when a ref is synced concurrently after clone", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const checkoutDir = join(rootDir, "checkout");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		// Initially mirror only has main; refs/pull/7/head will be written right after git clone completes.
		await syncRepoMirror({
			mirrorDir,
			remoteUrl: fixture.remoteDir,
			refs: ["main"],
			auth,
		});

		const fetchLog = join(rootDir, "missing-ref-fetches.log");
		await withGitShim(
			(realGit) => `#!/bin/sh
cmd=""
for arg in "$@"; do
  case "$arg" in
    clone|fetch)
      cmd="$arg"
      break
      ;;
  esac
done
if [ "$cmd" = "fetch" ]; then
  printf '%s\\n' "$*" >> '${fetchLog}'
  exec '${realGit}' "$@"
fi
if [ "$cmd" = "clone" ]; then
  '${realGit}' "$@"
  status=$?
  if [ "$status" -eq 0 ]; then
    '${realGit}' -C '${mirrorDir}' fetch --no-tags --force '${fixture.remoteDir}' 'refs/pull/7/head:refs/pull/7/head' >/dev/null 2>&1
  fi
  exit "$status"
fi
exec '${realGit}' "$@"
`,
			async () => {
				await checkoutFromMirror({
					mirrorDir,
					dir: checkoutDir,
					fullName: "acme/app",
					ref: "refs/pull/7/head",
					extraRefs: ["main"],
					detached: true,
					remoteUrl: fixture.remoteDir,
				});
			},
		);

		assert.equal(
			(await runGit(["rev-parse", "HEAD"], { cwd: checkoutDir })).stdout.trim(),
			fixture.prSha,
		);
		assert.equal(
			(await runGit(["rev-parse", "refs/remotes/origin/main"], { cwd: checkoutDir })).stdout.trim(),
			fixture.mainSha,
		);
		const fetches = existsSync(fetchLog)
			? readFileSync(fetchLog, "utf8").trim().split("\n").filter(Boolean)
			: [];
		assert.equal(fetches.length, 1);
		assert.match(fetches[0] ?? "", /refs\/pull\/7\/head/);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("checkoutFromMirror cleans up and falls back to git init and fetch when local clone fails", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const checkoutDir = join(rootDir, "checkout");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		await syncRepoMirror({
			mirrorDir,
			remoteUrl: fixture.remoteDir,
			refs: ["main", "refs/pull/7/head"],
			auth,
		});

		const fetchLog = join(rootDir, "fallback-fetches.log");
		await withGitShim(
			(realGit) => `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "clone" ]; then
    mkdir -p '${checkoutDir}'
    printf 'partial' > '${checkoutDir}/partial.txt'
    echo "simulated local clone failure" >&2
    exit 128
  fi
  if [ "$arg" = "fetch" ]; then
    printf '%s\\n' "$*" >> '${fetchLog}'
    break
  fi
done
exec '${realGit}' "$@"
`,
			async () => {
				await checkoutFromMirror({
					mirrorDir,
					dir: checkoutDir,
					fullName: "acme/app",
					ref: "refs/pull/7/head",
					extraRefs: ["main"],
					detached: true,
					remoteUrl: fixture.remoteDir,
				});
			},
		);

		assert.equal(existsSync(join(checkoutDir, "partial.txt")), false);
		assert.equal(
			(await runGit(["rev-parse", "HEAD"], { cwd: checkoutDir })).stdout.trim(),
			fixture.prSha,
		);
		assert.equal(
			(await runGit(["rev-parse", "refs/remotes/origin/main"], { cwd: checkoutDir })).stdout.trim(),
			fixture.mainSha,
		);
		const fetches = readFileSync(fetchLog, "utf8").trim().split("\n").filter(Boolean);
		assert.equal(fetches.length, 2);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("checkoutFromMirror propagates AbortSignal without falling back", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const checkoutDir = join(rootDir, "checkout");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		await syncRepoMirror({
			mirrorDir,
			remoteUrl: fixture.remoteDir,
			refs: ["main"],
			auth,
		});

		const controller = new AbortController();
		controller.abort();
		await assert.rejects(
			() =>
				checkoutFromMirror({
					mirrorDir,
					dir: checkoutDir,
					fullName: "acme/app",
					ref: "main",
					detached: true,
					signal: controller.signal,
				}),
			{ name: "AbortError" },
		);
		assert.equal(existsSync(checkoutDir), false);

		// Also verify mid-clone abort normalizes GitError to AbortError, cleans up partial dir, and never falls back.
		const midCloneController = new AbortController();
		const midCloneDir = join(rootDir, "mid-clone-checkout");
		const cloneStartedMarker = join(rootDir, "clone-started");
		const fallbackLog = join(rootDir, "abort-fallback.log");
		await withGitShim(
			(realGit) => `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "clone" ]; then
    mkdir -p '${midCloneDir}'
    printf 'partial' > '${midCloneDir}/partial.txt'
    printf 'started' > '${cloneStartedMarker}'
    sleep 30
    exit 1
  fi
  if [ "$arg" = "fetch" ]; then
    printf '%s\\n' "$*" >> '${fallbackLog}'
    break
  fi
done
exec '${realGit}' "$@"
`,
			async () => {
				const checkoutPromise = checkoutFromMirror({
					mirrorDir,
					dir: midCloneDir,
					fullName: "acme/app",
					ref: "main",
					detached: true,
					signal: midCloneController.signal,
				});
				const deadline = Date.now() + 5000;
				while (!existsSync(cloneStartedMarker) && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
				assert.equal(existsSync(cloneStartedMarker), true, "expected git clone shim to start");
				midCloneController.abort();
				await assert.rejects(() => checkoutPromise, { name: "AbortError" });
			},
		);
		assert.equal(existsSync(midCloneDir), false);
		assert.equal(existsSync(fallbackLog), false);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});
