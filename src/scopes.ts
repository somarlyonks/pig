import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 5_000;

export interface SystemdScopeSupport {
	readonly systemdRun: string;
	readonly bash: string;
	readonly slice: string;
}

export interface SpawnSpec {
	readonly command: string;
	readonly args: readonly string[];
}

function findOnPath(program: string): string | null {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, program);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export function sliceNameForRoot(root: string): string {
	const digest = createHash("sha256").update(resolve(root)).digest("hex").slice(0, 8);
	return `app-pig-${digest}.slice`;
}

/**
 * Wraps a bash command in a transient Linux `systemd-run --user --scope` unit
 * when supported, giving each agent command its own cgroup so OOM kills the
 * runaway command instead of the PiG host or runner process.
 */
export function buildBashSpawnSpec(
	command: string,
	scope: SystemdScopeSupport | null,
	fallbackBash = "/bin/bash",
): SpawnSpec {
	if (!scope) {
		return { command: fallbackBash, args: ["-lc", command] };
	}
	return {
		command: scope.systemdRun,
		args: [
			"--user",
			"--scope",
			"--quiet",
			"--collect",
			`--slice=${scope.slice}`,
			"--description=PiG agent bash command",
			"--",
			scope.bash,
			"-lc",
			command,
		],
	};
}

const cachedSupport = new Map<string, Promise<SystemdScopeSupport | null>>();

/**
 * Probes once per workspace root whether Linux user-manager `systemd-run --user --scope`
 * is available. Returns `null` on macOS, Windows, and containers without a systemd
 * user session so callers transparently fall back to direct `/bin/bash`.
 */
export function detectSystemdScopeSupport(
	workspaceRoot: string,
	options: {
		platform?: NodeJS.Platform;
		probe?: (cmd: string, args: string[]) => Promise<void>;
	} = {},
): Promise<SystemdScopeSupport | null> {
	const platform = options.platform ?? process.platform;
	if (platform !== "linux") {
		return Promise.resolve(null);
	}
	if (options.probe) {
		return runProbe(workspaceRoot, options.probe);
	}
	const key = resolve(workspaceRoot);
	let pending = cachedSupport.get(key);
	if (!pending) {
		pending = runProbe(key, async (cmd, args) => {
			await execFileAsync(cmd, args, { timeout: PROBE_TIMEOUT_MS });
		});
		cachedSupport.set(key, pending);
	}
	return pending;
}

async function runProbe(
	workspaceRoot: string,
	probe: (cmd: string, args: string[]) => Promise<void>,
): Promise<SystemdScopeSupport | null> {
	const systemdRun = findOnPath("systemd-run");
	const bash = existsSync("/bin/bash") ? "/bin/bash" : findOnPath("bash");
	if (!systemdRun || !bash) return null;
	const slice = sliceNameForRoot(workspaceRoot);
	const spec = buildBashSpawnSpec("true", { systemdRun, bash, slice }, bash);
	try {
		await probe(spec.command, [...spec.args]);
		return { systemdRun, bash, slice };
	} catch {
		return null;
	}
}
