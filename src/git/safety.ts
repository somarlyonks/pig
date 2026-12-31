import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	ftruncateSync,
	lstatSync,
	mkdtempSync,
	openSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertSafeCheckoutParents, removeCheckoutPath } from "../checkout-path.ts";
import { runGit } from "./exec.ts";

export async function withGitAskpass<T>(
	operation: (askpassPath: string) => Promise<T>,
): Promise<T> {
	const directory = mkdtempSync(join(tmpdir(), "pig-askpass-"));
	const askpassPath = join(directory, `${randomUUID()}.sh`);
	writeFileSync(
		askpassPath,
		`#!/bin/sh
case "$1" in
  Username*) printf '%s\\n' "x-access-token" ;;
  *) printf '%s\\n' "$PIG_GIT_TOKEN" ;;
esac
`,
		{ mode: 0o700 },
	);
	try {
		return await operation(askpassPath);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export function assertSafeGitRef(ref: string): void {
	if (
		ref.length === 0 ||
		ref.startsWith("-") ||
		ref.includes("..") ||
		ref.includes("@{") ||
		ref.includes("\\") ||
		ref.includes(" ") ||
		/[\u0000-\u001f\u007f~^:?*[\]]/.test(ref)
	) {
		throw new Error(`Unsafe git reference: ${ref}`);
	}
}

export function resetLocalGitConfig(cwd: string, fullName: string): void {
	const realRoot = realpathSync(cwd);
	const rootStat = lstatSync(realRoot);
	const gitDir = resolve(realRoot, ".git");

	let gitDirStat;
	try {
		gitDirStat = lstatSync(gitDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new Error(`Refusing to reset Git config: .git directory does not exist in ${cwd}`);
		}
		throw error;
	}
	if (gitDirStat.isSymbolicLink()) {
		throw new Error("Refusing to reset Git config: .git is a symbolic link");
	}
	if (!gitDirStat.isDirectory()) {
		throw new Error("Refusing to reset Git config: .git is not a directory");
	}
	if (gitDirStat.dev !== rootStat.dev) {
		throw new Error("Refusing to reset Git config: .git is on a different filesystem");
	}

	const configPath = resolve(gitDir, "config");

	let configStat;
	try {
		configStat = lstatSync(configPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}
	if (configStat) {
		if (configStat.isSymbolicLink()) {
			throw new Error("Refusing to reset Git config: .git/config is a symbolic link");
		}
		if (!configStat.isFile()) {
			throw new Error("Refusing to reset Git config: .git/config is not a regular file");
		}
		if (configStat.nlink > 1) {
			throw new Error("Refusing to reset Git config: .git/config is hard-linked");
		}
	}

	const flags =
		constants.O_WRONLY |
		constants.O_CREAT |
		(constants.O_NOFOLLOW ?? 0) |
		(constants.O_NONBLOCK ?? 0);
	const fd = openSync(configPath, flags, 0o666);
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile()) {
			throw new Error("Refusing to reset Git config: .git/config is not a regular file");
		}
		if (opened.nlink > 1) {
			throw new Error("Refusing to reset Git config: .git/config is hard-linked");
		}
		if (opened.nlink !== 1) {
			throw new Error("Refusing to reset Git config: .git/config was unlinked");
		}
		ftruncateSync(fd, 0);
		writeFileSync(
			fd,
			`[core]
	repositoryformatversion = 0
	filemode = true
	bare = false
[remote "origin"]
	url = https://github.com/${fullName}.git
	fetch = +refs/heads/*:refs/remotes/origin/*
`,
		);
	} finally {
		closeSync(fd);
	}
}

export interface WorkflowGuardResult {
	reverted: string[];
}

export async function revertWorkflowChanges(
	cwd: string,
	changedPaths: string[],
	signal?: AbortSignal,
): Promise<WorkflowGuardResult> {
	const reverted: string[] = [];
	for (const path of changedPaths) {
		if (!path.startsWith(".github/workflows/")) {
			continue;
		}
		await assertSafeCheckoutParents(cwd, path);
		const existsAtHead = await runGit(["cat-file", "-e", `HEAD:${path}`], {
			cwd,
			signal,
			allowFailure: true,
		});
		if (existsAtHead.code === 0) {
			await runGit(["checkout", "-q", "HEAD", "--", path], { cwd, signal });
		} else {
			await runGit(["reset", "-q", "HEAD", "--", path], {
				cwd,
				signal,
				allowFailure: true,
			});
			await removeCheckoutPath(cwd, path);
		}
		reverted.push(path);
	}
	return { reverted };
}
