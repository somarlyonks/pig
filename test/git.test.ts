import { test } from "node:test";
import assert from "node:assert/strict";
import {
	chmodSync,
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
import { abortError } from "../src/abort-error.ts";
import { CheckoutPathError } from "../src/checkout-path.ts";
import { createDiffPageWindow } from "../src/git/diff.ts";
import {
	assertSafeGitRef,
	branchSlug,
	checkoutFromMirror,
	commitAll,
	DiffTooLargeError,
	diffRange,
	diffScoped,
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
		await resetLocalGitConfig(directory, "acme/app");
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

		await assert.rejects(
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

		await assert.rejects(
			() => resetLocalGitConfig(repoDir, "acme/app"),
			/symbolic link/,
		);
		assert.equal(existsSync(missingCanary), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resetLocalGitConfig rejects symlinked .git directory", async () => {
	const root = temporaryDirectory();
	try {
		const repoDir = join(root, "repo");
		const externalDir = join(root, "external-git");
		const externalConfig = join(externalDir, "config");
		mkdirSync(repoDir);
		mkdirSync(externalDir);
		writeFileSync(externalConfig, "[external]\n\tuntouched = true\n");
		symlinkSync(externalDir, join(repoDir, ".git"));

		await assert.rejects(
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

		await assert.rejects(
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
		await resetLocalGitConfig(repoDir, "acme/app");
		const configPath = join(repoDir, ".git", "config");
		assert.equal(lstatSync(configPath).isFile(), true);
		assert.match(readFileSync(configPath, "utf8"), /url = https:\/\/github\.com\/acme\/app\.git/);

		// Directory at .git/config is rejected cleanly.
		unlinkSync(configPath);
		mkdirSync(configPath);
		await assert.rejects(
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

test("listChangedPaths detects modified, untracked, and assume-unchanged staged files", async () => {
	const directory = temporaryDirectory();
	try {
		await runGit(["init", "-q"], { cwd: directory });
		await runGit(["config", "user.email", "test@example.com"], { cwd: directory });
		await runGit(["config", "user.name", "Test"], { cwd: directory });
		writeFileSync(join(directory, "tracked.txt"), "initial\n");
		await runGit(["add", "tracked.txt"], { cwd: directory });
		await runGit(["commit", "-q", "-m", "initial"], { cwd: directory });

		// 1. Modified tracked file
		writeFileSync(join(directory, "tracked.txt"), "modified\n");
		// 2. Untracked file
		writeFileSync(join(directory, "untracked.txt"), "new\n");
		// 3. Staged --assume-unchanged file (present in index, absent from HEAD and worktree)
		const blob = (
			await runGit(["hash-object", "-w", "/dev/null"], { cwd: directory })
		).stdout.trim();
		await runGit(["update-index", "--add", "--cacheinfo", `100644,${blob},assumed.txt`], {
			cwd: directory,
		});
		await runGit(["update-index", "--assume-unchanged", "assumed.txt"], {
			cwd: directory,
		});

		assert.deepEqual(await listChangedPaths(directory), [
			"assumed.txt",
			"tracked.txt",
			"untracked.txt",
		]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("commits all changes and returns null for an empty tree or clean repo", async () => {
	const directory = temporaryDirectory();
	try {
		await runGit(["init", "-q"], { cwd: directory });
		// Unborn HEAD with no files returns null.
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

		// Clean repo with existing HEAD returns null without creating a new commit.
		assert.equal(
			await commitAll({ cwd: directory, message: "still nothing", name: "PiG", email: "pig@example.com" }),
			null,
		);
		assert.equal((await runGit(["rev-parse", "HEAD"], { cwd: directory })).stdout.trim(), sha);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("commitAll propagates unexpected git diff --cached --quiet failures", async () => {
	const directory = temporaryDirectory();
	try {
		await runGit(["init", "-q"], { cwd: directory });
		await runGit(["config", "user.email", "test@example.com"], { cwd: directory });
		await runGit(["config", "user.name", "Test"], { cwd: directory });
		writeFileSync(join(directory, "file.txt"), "content\n");
		await runGit(["add", "file.txt"], { cwd: directory });
		await runGit(["commit", "-q", "-m", "initial"], { cwd: directory });

		// Corrupt the HEAD tree object so `git add -A` succeeds while `git diff --cached --quiet` exits with 128.
		const treeSha = (await runGit(["rev-parse", "HEAD^{tree}"], { cwd: directory })).stdout.trim();
		const objectPath = join(directory, ".git", "objects", treeSha.slice(0, 2), treeSha.slice(2));
		chmodSync(objectPath, 0o644);
		writeFileSync(objectPath, "corrupt");

		await assert.rejects(
			() =>
				commitAll({
					cwd: directory,
					message: "should fail",
					name: "PiG",
					email: "pig@example.com",
				}),
			(error: unknown) => error instanceof GitError && /^git diff failed:/.test(error.message),
		);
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

async function createMultiPrRemoteFixture(
	rootDir: string,
	prCount: number,
): Promise<{ remoteDir: string; mainSha: string; prShas: Map<number, string> }> {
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

	const prShas = new Map<number, string>();
	for (let pr = 1; pr <= prCount; pr++) {
		await runGit(["checkout", "-q", mainSha], { cwd: seedDir });
		writeFileSync(join(seedDir, `pr-${pr}.txt`), `pr ${pr}\n`);
		await runGit(["add", `pr-${pr}.txt`], { cwd: seedDir });
		await runGit(["commit", "-q", "-m", `pr ${pr}`], { cwd: seedDir });
		const sha = (await runGit(["rev-parse", "HEAD"], { cwd: seedDir })).stdout.trim();
		await runGit(["push", "-q", remoteDir, `HEAD:refs/pull/${pr}/head`], { cwd: seedDir });
		prShas.set(pr, sha);
	}

	return { remoteDir, mainSha, prShas };
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(path)) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out waiting for file: ${path}`);
}

test("syncRepoMirror coalesces 5 concurrent calls into one deduplicated git fetch", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createMultiPrRemoteFixture(rootDir, 5);
		const mirrorDir = join(rootDir, "mirror.git");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		const fetches = await withGitFetchRecorder(async (readFetches) => {
			await Promise.all(
				[1, 2, 3, 4, 5].map((pr) =>
					syncRepoMirror({
						mirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["main", `refs/pull/${pr}/head`],
						auth,
					}),
				),
			);
			return readFetches();
		});

		assert.equal(fetches.length, 1);
		const mainMatches = (fetches[0] ?? "").match(/main:refs\/pig-mirror\/main/g) ?? [];
		assert.equal(mainMatches.length, 1);
		for (let pr = 1; pr <= 5; pr++) {
			assert.match(fetches[0] ?? "", new RegExp(`refs/pull/${pr}/head:refs/pull/${pr}/head`));
			assert.equal(
				(await runGit(["rev-parse", `refs/pull/${pr}/head`], { cwd: mirrorDir })).stdout.trim(),
				fixture.prShas.get(pr),
			);
		}
		assert.equal(
			(await runGit(["rev-parse", "refs/pig-mirror/main"], { cwd: mirrorDir })).stdout.trim(),
			fixture.mainSha,
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("syncRepoMirror keeps colliding targetRefs and different remotes in separate fetches", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createRemoteFixture(rootDir);
		const mirrorDir = join(rootDir, "mirror.git");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		const collisionFetches = await withGitFetchRecorder(async (readFetches) => {
			await Promise.all([
				syncRepoMirror({
					mirrorDir,
					remoteUrl: fixture.remoteDir,
					refs: ["feature+a"],
					auth,
				}),
				syncRepoMirror({
					mirrorDir,
					remoteUrl: fixture.remoteDir,
					refs: ["feature@a"],
					auth,
				}),
			]);
			return readFetches();
		});
		assert.equal(collisionFetches.length, 2);

		const secondRoot = join(rootDir, "remote-2");
		mkdirSync(secondRoot, { recursive: true });
		const secondFixture = await createRemoteFixture(secondRoot);
		const remoteFetches = await withGitFetchRecorder(async (readFetches) => {
			await Promise.all([
				syncRepoMirror({
					mirrorDir,
					remoteUrl: fixture.remoteDir,
					refs: ["main"],
					auth,
				}),
				syncRepoMirror({
					mirrorDir,
					remoteUrl: secondFixture.remoteDir,
					refs: ["refs/pull/7/head"],
					auth,
				}),
			]);
			return readFetches();
		});
		assert.equal(remoteFetches.length, 2);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("syncRepoMirror isolates per-caller errors on coalesced batch fetch failure", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createMultiPrRemoteFixture(rootDir, 5);
		const mirrorDir = join(rootDir, "mirror.git");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		const results = await Promise.allSettled([
			syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: ["main", "refs/pull/1/head"],
				auth,
			}),
			syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: ["main", "refs/pull/2/head"],
				auth,
			}),
			syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: ["main", "refs/pull/999/head"],
				auth,
			}),
			syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: ["main", "refs/pull/4/head"],
				auth,
			}),
			syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: ["main", "refs/pull/5/head"],
				auth,
			}),
		]);

		assert.equal(results[0]?.status, "fulfilled");
		assert.equal(results[1]?.status, "fulfilled");
		assert.equal(results[2]?.status, "rejected");
		if (results[2]?.status === "rejected") {
			assert.ok(results[2].reason instanceof GitError);
		}
		assert.equal(results[3]?.status, "fulfilled");
		assert.equal(results[4]?.status, "fulfilled");

		for (const pr of [1, 2, 4, 5]) {
			assert.equal(
				(await runGit(["rev-parse", `refs/pull/${pr}/head`], { cwd: mirrorDir })).stdout.trim(),
				fixture.prShas.get(pr),
			);
		}
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("syncRepoMirror handles per-caller AbortSignal cancellation without aborting remaining coalesced callers", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createMultiPrRemoteFixture(rootDir, 4);
		const mirrorDir = join(rootDir, "mirror.git");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		// Initialize mirror first so the shim only gates the fetch call.
		await syncRepoMirror({ mirrorDir, remoteUrl: fixture.remoteDir, refs: [], auth });

		const startedPath = join(rootDir, "fetch-started-1");
		const releasePath = join(rootDir, "fetch-release-1");
		await withGitShim(
			(realGit) => `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    touch '${startedPath}'
    while [ ! -f '${releasePath}' ]; do
      sleep 0.02
    done
    break
  fi
done
exec '${realGit}' "$@"
`,
			async () => {
				const c1 = new AbortController();
				const c2 = new AbortController();
				const p1 = syncRepoMirror({
					mirrorDir,
					remoteUrl: fixture.remoteDir,
					refs: ["main", "refs/pull/1/head"],
					auth,
					signal: c1.signal,
				});
				const p2 = syncRepoMirror({
					mirrorDir,
					remoteUrl: fixture.remoteDir,
					refs: ["main", "refs/pull/2/head"],
					auth,
					signal: c2.signal,
				});

				await waitForFile(startedPath);
				c1.abort();
				await assert.rejects(() => p1, { name: "AbortError" });

				// Release the shared fetch; caller 2 must still complete cleanly.
				writeFileSync(releasePath, "go\n");
				await p2;
			},
		);

		assert.equal(
			(await runGit(["rev-parse", "refs/pull/2/head"], { cwd: mirrorDir })).stdout.trim(),
			fixture.prShas.get(2),
		);

		// When all callers in the batch abort, the shared fetch itself is aborted.
		const startedPath2 = join(rootDir, "fetch-started-2");
		const releasePath2 = join(rootDir, "fetch-release-2");
		await withGitShim(
			(realGit) => `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    touch '${startedPath2}'
    while [ ! -f '${releasePath2}' ]; do
      sleep 0.02
    done
    break
  fi
done
exec '${realGit}' "$@"
`,
			async () => {
				const c3 = new AbortController();
				const c4 = new AbortController();
				const p3 = syncRepoMirror({
					mirrorDir,
					remoteUrl: fixture.remoteDir,
					refs: ["refs/pull/3/head"],
					auth,
					signal: c3.signal,
				});
				const p4 = syncRepoMirror({
					mirrorDir,
					remoteUrl: fixture.remoteDir,
					refs: ["refs/pull/4/head"],
					auth,
					signal: c4.signal,
				});

				await waitForFile(startedPath2);
				c3.abort();
				await assert.rejects(() => p3, { name: "AbortError" });
				c4.abort();
				await assert.rejects(() => p4, { name: "AbortError" });
			},
		);

		// Verify subsequent syncs on the same mirror still succeed after full batch abort.
		await syncRepoMirror({
			mirrorDir,
			remoteUrl: fixture.remoteDir,
			refs: ["refs/pull/3/head"],
			auth,
		});
		assert.equal(
			(await runGit(["rev-parse", "refs/pull/3/head"], { cwd: mirrorDir })).stdout.trim(),
			fixture.prShas.get(3),
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("syncRepoMirror coalesced fetch does not depend on an aborted caller's withGitAskpass file", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createMultiPrRemoteFixture(rootDir, 2);
		const mirrorDir = join(rootDir, "mirror.git");
		await syncRepoMirror({
			mirrorDir,
			remoteUrl: fixture.remoteDir,
			refs: [],
			auth: { token: "unused", askpassPath: "/bin/true" },
		});

		const startedPath = join(rootDir, "askpass-fetch-started");
		const releasePath = join(rootDir, "askpass-fetch-release");
		let caller1AskpassPath = "";

		await withGitShim(
			(realGit) => `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    touch '${startedPath}'
    while [ ! -f '${releasePath}' ]; do
      sleep 0.02
    done
    if [ -z "$GIT_ASKPASS" ] || [ ! -x "$GIT_ASKPASS" ]; then
      echo "missing or non-executable GIT_ASKPASS: $GIT_ASKPASS" >&2
      exit 1
    fi
    "$GIT_ASKPASS" "Password for 'https://github.com':" >/dev/null || exit 1
    break
  fi
done
exec '${realGit}' "$@"
`,
			async () => {
				let releaseGate!: () => void;
				const gate = new Promise<void>((resolve) => {
					releaseGate = resolve;
				});
				let lockAcquired!: () => void;
				const lockReady = new Promise<void>((resolve) => {
					lockAcquired = resolve;
				});
				const lockHolder = withMirrorLock(mirrorDir, async () => {
					lockAcquired();
					await gate;
				});
				await lockReady;

				let caller1Enqueued!: () => void;
				const caller1Ready = new Promise<void>((resolve) => {
					caller1Enqueued = resolve;
				});
				let caller2Enqueued!: () => void;
				const caller2Ready = new Promise<void>((resolve) => {
					caller2Enqueued = resolve;
				});

				const c1 = new AbortController();
				const c2 = new AbortController();
				const p1 = withGitAskpass((askpassPath) => {
					caller1AskpassPath = askpassPath;
					const promise = syncRepoMirror({
						mirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["main", "refs/pull/1/head"],
						auth: { token: "token-1", askpassPath },
						signal: c1.signal,
					});
					caller1Enqueued();
					return promise;
				});
				const p2 = withGitAskpass((askpassPath) => {
					const promise = syncRepoMirror({
						mirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["main", "refs/pull/2/head"],
						auth: { token: "token-2", askpassPath },
						signal: c2.signal,
					});
					caller2Enqueued();
					return promise;
				});

				await Promise.all([caller1Ready, caller2Ready]);
				releaseGate();
				await lockHolder;

				await waitForFile(startedPath);
				c1.abort();
				await assert.rejects(() => p1, { name: "AbortError" });
				assert.notEqual(caller1AskpassPath, "");
				assert.equal(existsSync(caller1AskpassPath), false);

				writeFileSync(releasePath, "go\n");
				await p2;
			},
		);

		assert.equal(
			(await runGit(["rev-parse", "refs/pull/2/head"], { cwd: mirrorDir })).stdout.trim(),
			fixture.prShas.get(2),
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("syncRepoMirror skips remote fetches when expectedCommits already match local mirror refs", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createMultiPrRemoteFixture(rootDir, 2);
		const mirrorDir = join(rootDir, "mirror.git");
		const auth = { token: "unused", askpassPath: "/bin/true" };

		// Initial sync populates main and PR 1.
		await syncRepoMirror({
			mirrorDir,
			remoteUrl: fixture.remoteDir,
			refs: ["main", "refs/pull/1/head"],
			auth,
		});

		await withGitFetchRecorder(async (readFetches) => {
			// Both refs already match expectedCommits -> zero remote fetches.
			await syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: ["main", "refs/pull/1/head"],
				auth,
				expectedCommits: {
					main: fixture.mainSha,
					"refs/pull/1/head": fixture.prShas.get(1)!,
				},
			});
			assert.deepEqual(readFetches(), []);

			// main matches locally, PR 2 is missing -> fetches only PR 2.
			await syncRepoMirror({
				mirrorDir,
				remoteUrl: fixture.remoteDir,
				refs: ["main", "refs/pull/2/head"],
				auth,
				expectedCommits: {
					main: fixture.mainSha,
					"refs/pull/2/head": fixture.prShas.get(2)!,
				},
			});
			const fetchesAfterPr2 = readFetches();
			assert.equal(fetchesAfterPr2.length, 1);
			assert.match(fetchesAfterPr2[0] ?? "", /refs\/pull\/2\/head:refs\/pull\/2\/head/);
			assert.doesNotMatch(fetchesAfterPr2[0] ?? "", /main:refs\/pig-mirror\/main/);

			// Coalesced caller without expectedCommits still triggers a fresh fetch for shared ref.
			await Promise.all([
				syncRepoMirror({
					mirrorDir,
					remoteUrl: fixture.remoteDir,
					refs: ["main"],
					auth,
					expectedCommits: { main: fixture.mainSha },
				}),
				syncRepoMirror({
					mirrorDir,
					remoteUrl: fixture.remoteDir,
					refs: ["main"],
					auth,
				}),
			]);
			const fetchesAfterMixed = readFetches();
			assert.equal(fetchesAfterMixed.length, 2);
			assert.match(fetchesAfterMixed[1] ?? "", /main:refs\/pig-mirror\/main/);
		});
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("syncRepoMirror retries coalesced refs with distinct caller tokens so a stale token does not fail valid callers", async () => {
	const rootDir = temporaryDirectory();
	try {
		const fixture = await createMultiPrRemoteFixture(rootDir, 2);
		const multiMirrorDir = join(rootDir, "multi-mirror.git");
		const singleMirrorDir = join(rootDir, "single-mirror.git");
		const fetchLog = join(rootDir, "auth-fetches.log");

		await withGitShim(
			(realGit) => `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    printf '%s|%s\\n' "$PIG_GIT_TOKEN" "$*" >> '${fetchLog}'
    if [ "$PIG_GIT_TOKEN" != "valid-token" ]; then
      echo "authentication failed for token $PIG_GIT_TOKEN" >&2
      exit 128
    fi
    break
  fi
done
exec '${realGit}' "$@"
`,
			async () => {
				// 1. Multi-ref batch: Caller 1 & Caller 3 have the same bad token, Caller 2 has a valid token.
				const multiResults = await Promise.allSettled([
					syncRepoMirror({
						mirrorDir: multiMirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["main", "refs/pull/1/head"],
						auth: { token: "expired-token", askpassPath: "/bin/true" },
					}),
					syncRepoMirror({
						mirrorDir: multiMirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["main", "refs/pull/2/head"],
						auth: { token: "valid-token", askpassPath: "/bin/true" },
					}),
					syncRepoMirror({
						mirrorDir: multiMirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["main", "refs/pull/1/head"],
						auth: { token: "expired-token", askpassPath: "/bin/true" },
					}),
				]);

				assert.equal(multiResults[0]?.status, "rejected");
				if (multiResults[0]?.status === "rejected") {
					assert.ok(multiResults[0].reason instanceof GitError);
				}
				assert.equal(multiResults[1]?.status, "fulfilled");
				assert.equal(multiResults[2]?.status, "rejected");
				if (multiResults[2]?.status === "rejected") {
					assert.ok(multiResults[2].reason instanceof GitError);
				}

				assert.equal(
					(await runGit(["rev-parse", "refs/pig-mirror/main"], { cwd: multiMirrorDir })).stdout.trim(),
					fixture.mainSha,
				);
				assert.equal(
					(await runGit(["rev-parse", "refs/pull/2/head"], { cwd: multiMirrorDir })).stdout.trim(),
					fixture.prShas.get(2),
				);

				// Verify duplicate bad tokens were not retried redundantly for refs/pull/1/head.
				const multiLogLines = readFileSync(fetchLog, "utf8").trim().split("\n").filter(Boolean);
				const pr1Attempts = multiLogLines.filter(
					(line) => line.includes("refs/pull/1/head") && !line.includes("refs/pull/2/head"),
				);
				assert.equal(pr1Attempts.length, 1);

				// 2. Single-ref batch: Caller 1 has a bad token, Caller 2 has a valid token, both need main.
				writeFileSync(fetchLog, "");
				const singleResults = await Promise.allSettled([
					syncRepoMirror({
						mirrorDir: singleMirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["main"],
						auth: { token: "expired-token", askpassPath: "/bin/true" },
					}),
					syncRepoMirror({
						mirrorDir: singleMirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["main"],
						auth: { token: "valid-token", askpassPath: "/bin/true" },
					}),
				]);

				assert.equal(singleResults[0]?.status, "fulfilled");
				assert.equal(singleResults[1]?.status, "fulfilled");
				assert.equal(
					(await runGit(["rev-parse", "refs/pig-mirror/main"], { cwd: singleMirrorDir })).stdout.trim(),
					fixture.mainSha,
				);

				// 3. Single-ref batch where all distinct tokens are bad: dedupes duplicate tokens and rejects all.
				writeFileSync(fetchLog, "");
				const allBadResults = await Promise.allSettled([
					syncRepoMirror({
						mirrorDir: singleMirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["refs/pull/1/head"],
						auth: { token: "expired-token", askpassPath: "/bin/true" },
					}),
					syncRepoMirror({
						mirrorDir: singleMirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["refs/pull/1/head"],
						auth: { token: "expired-token", askpassPath: "/bin/true" },
					}),
					syncRepoMirror({
						mirrorDir: singleMirrorDir,
						remoteUrl: fixture.remoteDir,
						refs: ["refs/pull/1/head"],
						auth: { token: "revoked-token", askpassPath: "/bin/true" },
					}),
				]);

				for (const result of allBadResults) {
					assert.equal(result.status, "rejected");
					if (result.status === "rejected") {
						assert.ok(result.reason instanceof GitError);
					}
				}
				const allBadAttempts = readFileSync(fetchLog, "utf8").trim().split("\n").filter(Boolean);
				assert.equal(allBadAttempts.length, 2);
			},
		);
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

test("diffScoped slices accurately across chunk boundaries and split multi-byte UTF-8 sequences", async () => {
	const rootDir = temporaryDirectory();
	try {
		const sampleDiff = [
			"diff --git a/utf8.txt b/utf8.txt",
			"@@ -1,3 +1,3 @@",
			"+line-1-emoji-😀-end",
			"+line-2-cjk-中文测试-end",
			"+line-3-ascii-tail",
			"",
		].join("\n");
		const expectedLines = sampleDiff.split("\n");
		const payloadPath = join(rootDir, "payload.bin");
		const emitterPath = join(rootDir, "emit-chunks.mjs");
		writeFileSync(payloadPath, Buffer.from(sampleDiff, "utf8"));
		// Emit 3 bytes per chunk to split 4-byte emoji, 3-byte CJK, and line boundaries.
		writeFileSync(
			emitterPath,
			[
				`import { readFileSync } from "node:fs";`,
				`const buf = readFileSync(${JSON.stringify(payloadPath)});`,
				`for (let i = 0; i < buf.length; i += 3) {`,
				`  process.stdout.write(buf.subarray(i, i + 3));`,
				`  await new Promise((r) => setImmediate(r));`,
				`}`,
			].join("\n"),
		);

		await withGitShim(
			() => `#!/bin/sh
exec '${process.execPath}' '${emitterPath}'
`,
			async () => {
				// Full read reaches EOF and reports exact totalLines matching raw.split("\n").
				const full = await diffScoped({
					cwd: rootDir,
					base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					offset: 1,
					limit: 50,
				});
				assert.equal(full.output, sampleDiff);
				assert.equal(full.totalLines, expectedLines.length);
				assert.equal(full.returnedLines, expectedLines.length);
				assert.equal(full.truncated, false);

				// Paginated slice stops early, omits totalLines, and preserves decoded UTF-8 text.
				const page = await diffScoped({
					cwd: rootDir,
					base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					offset: 2,
					limit: 3,
				});
				assert.equal(page.output, expectedLines.slice(1, 4).join("\n"));
				assert.equal(page.totalLines, undefined);
				assert.equal(page.returnedLines, 3);
				assert.equal(page.truncated, true);

				// Offset past EOF returns empty output with exact totalLines and truncated=false.
				const pastEof = await diffScoped({
					cwd: rootDir,
					base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					offset: 99,
					limit: 10,
				});
				assert.equal(pastEof.output, "");
				assert.equal(pastEof.totalLines, expectedLines.length);
				assert.equal(pastEof.returnedLines, 0);
				assert.equal(pastEof.truncated, false);
			},
		);

		// Verify no-trailing-newline output matches raw.split("\n") exactly.
		const noTrailingNewline = "line-a\nline-b\nline-c";
		writeFileSync(payloadPath, Buffer.from(noTrailingNewline, "utf8"));
		await withGitShim(
			() => `#!/bin/sh
exec '${process.execPath}' '${emitterPath}'
`,
			async () => {
				const exact = await diffScoped({
					cwd: rootDir,
					base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					offset: 1,
					limit: 3,
				});
				assert.equal(exact.output, noTrailingNewline);
				assert.equal(exact.totalLines, 3);
				assert.equal(exact.returnedLines, 3);
				assert.equal(exact.truncated, false);
			},
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("diffScoped enforces 48,000-char budget and stops early on large diffs", async () => {
	const rootDir = temporaryDirectory();
	try {
		// 1. Multi-line diff exceeding 48,000 characters within limit stops early.
		const multiLineEmitter = join(rootDir, "emit-multiline.mjs");
		writeFileSync(
			multiLineEmitter,
			[
				`const line = "+" + "a".repeat(199) + "\\n";`,
				`const chunk = Buffer.from(line.repeat(50), "utf8");`,
				`process.stdout.on("error", () => process.exit(0));`,
				`for (let i = 0; i < 400; i++) {`,
				`  if (!process.stdout.write(chunk)) {`,
				`    await new Promise((r) => process.stdout.once("drain", r));`,
				`  }`,
				`}`,
			].join("\n"),
		);

		await withGitShim(
			() => `#!/bin/sh
exec '${process.execPath}' '${multiLineEmitter}'
`,
			async () => {
				const capped = await diffScoped({
					cwd: rootDir,
					base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					offset: 1,
					limit: 500,
				});
				assert.equal(capped.output.length, 48_000);
				assert.equal(capped.truncated, true);
				assert.equal(capped.totalLines, undefined);
				assert.ok(capped.returnedLines > 0 && capped.returnedLines < 500);
			},
		);

		// 2. Single line > 48,000 characters truncates cleanly without buffering the whole line.
		const giantLineEmitter = join(rootDir, "emit-giant-line.mjs");
		writeFileSync(
			giantLineEmitter,
			[
				`const chunk = Buffer.from("x".repeat(16_384), "utf8");`,
				`process.stdout.on("error", () => process.exit(0));`,
				`for (let i = 0; i < 20; i++) {`,
				`  if (!process.stdout.write(chunk)) {`,
				`    await new Promise((r) => process.stdout.once("drain", r));`,
				`  }`,
				`}`,
			].join("\n"),
		);

		await withGitShim(
			() => `#!/bin/sh
exec '${process.execPath}' '${giantLineEmitter}'
`,
			async () => {
				const single = await diffScoped({
					cwd: rootDir,
					base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					offset: 1,
					limit: 10,
				});
				assert.equal(single.output.length, 48_000);
				assert.equal(single.returnedLines, 1);
				assert.equal(single.truncated, true);
				assert.equal(single.totalLines, undefined);
			},
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("diffScoped supports commit mode (git show) and falls back to two-dot on unrelated histories", async () => {
	const rootDir = temporaryDirectory();
	try {
		const repoDir = join(rootDir, "repo");
		mkdirSync(repoDir, { recursive: true });
		await runGit(["init", "-q", "-b", "main"], { cwd: repoDir });
		await runGit(["config", "user.email", "test@example.com"], { cwd: repoDir });
		await runGit(["config", "user.name", "Test"], { cwd: repoDir });

		writeFileSync(join(repoDir, "a.txt"), "one\ntwo\n");
		await runGit(["add", "a.txt"], { cwd: repoDir });
		await runGit(["commit", "-q", "-m", "base commit"], { cwd: repoDir });
		const baseSha = (await runGit(["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();

		writeFileSync(join(repoDir, "a.txt"), "one\ntwo\nthree\n");
		writeFileSync(join(repoDir, "b.txt"), "beta\n");
		await runGit(["add", "-A"], { cwd: repoDir });
		await runGit(["commit", "-q", "-m", "second commit"], { cwd: repoDir });
		const headSha = (await runGit(["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();

		// Commit mode (git show) with path filter.
		const commitDiff = await diffScoped({
			cwd: repoDir,
			base: baseSha,
			head: headSha,
			commit: headSha,
			path: "b.txt",
		});
		assert.match(commitDiff.output, /second commit/);
		assert.match(commitDiff.output, /\+beta/);
		assert.doesNotMatch(commitDiff.output, /\+three/);
		assert.equal(commitDiff.truncated, false);
		assert.ok(commitDiff.totalLines !== undefined && commitDiff.totalLines > 0);

		// Empty diff returns zero lines cleanly.
		const emptyDiff = await diffScoped({
			cwd: repoDir,
			base: headSha,
			head: headSha,
		});
		assert.deepEqual(emptyDiff, {
			output: "",
			totalLines: 0,
			returnedLines: 0,
			truncated: false,
		});

		// Unrelated orphan history: three-dot fails genuinely, two-dot fallback succeeds.
		await runGit(["checkout", "-q", "--orphan", "unrelated"], { cwd: repoDir });
		await runGit(["rm", "-rfq", "."], { cwd: repoDir });
		writeFileSync(join(repoDir, "orphan.txt"), "from-orphan\n");
		await runGit(["add", "orphan.txt"], { cwd: repoDir });
		await runGit(["commit", "-q", "-m", "orphan root"], { cwd: repoDir });
		const orphanSha = (await runGit(["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();

		const fallbackScoped = await diffScoped({
			cwd: repoDir,
			base: baseSha,
			head: orphanSha,
		});
		assert.match(fallbackScoped.output, /\+from-orphan/);

		const fallbackRange = await diffRange({
			cwd: repoDir,
			base: baseSha,
			head: orphanSha,
		});
		assert.match(fallbackRange, /\+from-orphan/);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("diffRange throws DiffTooLargeError above maxBytes without invoking two-dot fallback", async () => {
	const rootDir = temporaryDirectory();
	try {
		const callLog = join(rootDir, "diff-calls.log");
		const emitterPath = join(rootDir, "emit-large-diff.mjs");
		writeFileSync(
			emitterPath,
			[
				`import { appendFileSync } from "node:fs";`,
				`appendFileSync(${JSON.stringify(callLog)}, process.argv.slice(2).join(" ") + "\\n");`,
				`process.stdout.on("error", () => process.exit(0));`,
				`const chunk = Buffer.from("+" + "z".repeat(4095) + "\\n", "utf8");`,
				`for (let i = 0; i < 64; i++) {`,
				`  if (!process.stdout.write(chunk)) {`,
				`    await new Promise((r) => process.stdout.once("drain", r));`,
				`  }`,
				`}`,
			].join("\n"),
		);

		await withGitShim(
			() => `#!/bin/sh
exec '${process.execPath}' '${emitterPath}' "$@"
`,
			async () => {
				await assert.rejects(
					() =>
						diffRange({
							cwd: rootDir,
							base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
							maxBytes: 10_000,
						}),
					(error: unknown) =>
						error instanceof DiffTooLargeError &&
						error.maxBytes === 10_000 &&
						error.receivedBytes > 10_000,
				);
			},
		);

		const calls = readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean);
		assert.equal(calls.length, 1, "expected only the three-dot diff call without two-dot fallback");
		assert.match(calls[0] ?? "", /aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\.\.\.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/);

		// Omitting maxBytes preserves the default 32 MiB safety ceiling.
		const defaultCapLog = join(rootDir, "default-cap-calls.log");
		const hugeEmitterPath = join(rootDir, "emit-over-32mib.mjs");
		writeFileSync(
			hugeEmitterPath,
			[
				`import { appendFileSync } from "node:fs";`,
				`appendFileSync(${JSON.stringify(defaultCapLog)}, process.argv.slice(2).join(" ") + "\\n");`,
				`process.stdout.on("error", () => process.exit(0));`,
				`const chunk = Buffer.alloc(65_536, 0x61);`,
				`for (let i = 0; i < 600; i++) {`,
				`  if (!process.stdout.write(chunk)) {`,
				`    await new Promise((r) => process.stdout.once("drain", r));`,
				`  }`,
				`}`,
			].join("\n"),
		);

		const defaultMaxBytes = 32 * 1024 * 1024;
		await withGitShim(
			() => `#!/bin/sh
exec '${process.execPath}' '${hugeEmitterPath}' "$@"
`,
			async () => {
				await assert.rejects(
					() =>
						diffRange({
							cwd: rootDir,
							base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
						}),
					(error: unknown) =>
						error instanceof DiffTooLargeError &&
						error.maxBytes === defaultMaxBytes &&
						error.receivedBytes > defaultMaxBytes,
				);
			},
		);

		const defaultCapCalls = readFileSync(defaultCapLog, "utf8").trim().split("\n").filter(Boolean);
		assert.equal(
			defaultCapCalls.length,
			1,
			"expected only the three-dot diff call when default 32 MiB cap is exceeded",
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("diffRange and diffScoped propagate AbortSignal and timeout without two-dot fallback", async () => {
	const rootDir = temporaryDirectory();
	try {
		// 1. Pre-aborted signal rejects immediately without spawning git.
		const preAbortedLog = join(rootDir, "pre-aborted.log");
		const preController = new AbortController();
		preController.abort();
		await withGitShim(
			() => `#!/bin/sh
printf '%s\\n' "$*" >> '${preAbortedLog}'
exit 0
`,
			async () => {
				await assert.rejects(
					() =>
						diffRange({
							cwd: rootDir,
							base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
							signal: preController.signal,
						}),
					{ name: "AbortError" },
				);
				await assert.rejects(
					() =>
						diffScoped({
							cwd: rootDir,
							base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
							signal: preController.signal,
						}),
					{ name: "AbortError" },
				);
			},
		);
		assert.equal(existsSync(preAbortedLog), false);

		// 2. Mid-stream AbortSignal kills child and does not fall back to two-dot.
		const abortLog = join(rootDir, "abort-calls.log");
		const startedMarker = join(rootDir, "diff-started");
		const midController = new AbortController();
		await withGitShim(
			() => `#!/bin/sh
printf '%s\\n' "$*" >> '${abortLog}'
printf 'started' > '${startedMarker}'
sleep 30
`,
			async () => {
				const promise = diffRange({
					cwd: rootDir,
					base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					signal: midController.signal,
				});
				const deadline = Date.now() + 5000;
				while (!existsSync(startedMarker) && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
				assert.equal(existsSync(startedMarker), true);
				midController.abort();
				await assert.rejects(() => promise, { name: "AbortError" });
			},
		);
		assert.equal(
			readFileSync(abortLog, "utf8").trim().split("\n").filter(Boolean).length,
			1,
			"expected no two-dot fallback after abort",
		);

		// 3. Timeout rejects with GitError and does not fall back to two-dot.
		const timeoutLog = join(rootDir, "timeout-calls.log");
		await withGitShim(
			() => `#!/bin/sh
printf '%s\\n' "$*" >> '${timeoutLog}'
sleep 30
`,
			async () => {
				await assert.rejects(
					() =>
						diffRange({
							cwd: rootDir,
							base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
							timeoutMs: 100,
						}),
					(error: unknown) => error instanceof GitError && /timed out/.test(error.message),
				);
			},
		);
		assert.equal(
			readFileSync(timeoutLog, "utf8").trim().split("\n").filter(Boolean).length,
			1,
			"expected no two-dot fallback after timeout",
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("createDiffPageWindow slices line windows, enforces char budgets, and decodes split UTF-8 chunks", () => {
	// 1. Empty output.
	const empty = createDiffPageWindow();
	assert.deepEqual(empty.finish(false), {
		output: "",
		totalLines: 0,
		returnedLines: 0,
		truncated: false,
	});

	// 2. Line windowing stops early once endIndex is reached.
	const paged = createDiffPageWindow({ offset: 2, limit: 2 });
	let stopped = false;
	paged.pushText("line1\nline2\nline3\nline4\n", () => {
		stopped = true;
	});
	assert.equal(stopped, true);
	assert.deepEqual(paged.finish(true), {
		output: "line2\nline3",
		returnedLines: 2,
		truncated: true,
	});

	// 3. Final page without early stop reports exact totalLines and truncated=false.
	const tail = createDiffPageWindow({ offset: 3, limit: 5 });
	let tailStopped = false;
	tail.pushText("a\nb\nc\nd", () => {
		tailStopped = true;
	});
	assert.equal(tailStopped, false);
	assert.deepEqual(tail.finish(false), {
		output: "c\nd",
		totalLines: 4,
		returnedLines: 2,
		truncated: false,
	});

	// 4. Character budget truncates mid-line and triggers stop.
	const charCapped = createDiffPageWindow({ offset: 1, limit: 10, maxChars: 8 });
	let capStopped = false;
	charCapped.pushText("12345\n67890\n", () => {
		capStopped = true;
	});
	assert.equal(capStopped, true);
	const capResult = charCapped.finish(true);
	assert.equal(capResult.output, "12345\n67");
	assert.equal(capResult.output.length, 8);
	assert.equal(capResult.returnedLines, 2);
	assert.equal(capResult.truncated, true);

	// 5. Character budget stops cleanly at newline separator boundary (outputChars + 1 > maxChars).
	const nlCapped = createDiffPageWindow({ offset: 1, limit: 10, maxChars: 5 });
	let nlStopped = false;
	nlCapped.pushText("12345\n678\n", () => {
		nlStopped = true;
	});
	assert.equal(nlStopped, true);
	const nlResult = nlCapped.finish(true);
	assert.equal(nlResult.output, "12345");
	assert.equal(nlResult.returnedLines, 1);
	assert.equal(nlResult.truncated, true);

	// 6. Split multi-byte UTF-8 chunks decode intact via pushChunk.
	const utf8 = createDiffPageWindow({ offset: 1, limit: 5 });
	const bytes = Buffer.from("héllo 🚀\nworld", "utf8");
	utf8.pushChunk(bytes.subarray(0, 2));
	utf8.pushChunk(bytes.subarray(2, 9));
	utf8.pushChunk(bytes.subarray(9));
	assert.deepEqual(utf8.finish(false), {
		output: "héllo 🚀\nworld",
		totalLines: 2,
		returnedLines: 2,
		truncated: false,
	});
});

test("abortError preserves Error reasons and wraps string or empty reasons as AbortError", () => {
	// 1. Preserves Error instance by identity.
	const customError = new TypeError("custom abort cause");
	const errorController = new AbortController();
	errorController.abort(customError);
	assert.equal(abortError(errorController.signal), customError);

	// 2. Wraps non-empty string reason as AbortError.
	const stringController = new AbortController();
	stringController.abort("cancelled by user");
	const fromString = abortError(stringController.signal);
	assert.equal(fromString.name, "AbortError");
	assert.equal(fromString.message, "cancelled by user");

	// 3. Wraps empty string reason as AbortError with default message.
	const emptyStringController = new AbortController();
	emptyStringController.abort("");
	const fromEmpty = abortError(emptyStringController.signal);
	assert.equal(fromEmpty.name, "AbortError");
	assert.equal(fromEmpty.message, "The operation was aborted");

	// 4. Wraps non-string / non-Error reasons as AbortError with default message.
	const objectController = new AbortController();
	objectController.abort({ code: 499 });
	const fromObject = abortError(objectController.signal);
	assert.equal(fromObject.name, "AbortError");
	assert.equal(fromObject.message, "The operation was aborted");

	// 5. Handles default AbortController.abort() (DOMException is an Error in Node).
	const defaultController = new AbortController();
	defaultController.abort();
	const fromDefault = abortError(defaultController.signal);
	assert.equal(fromDefault.name, "AbortError");
});

