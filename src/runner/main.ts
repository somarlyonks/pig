import { resolve } from "node:path";
import { createLogger } from "../logger.ts";
import { fetchServedRepos, legacyRepoListWarning, parseRunnerUrl } from "./repos.ts";
import { runRunnerSession } from "./session.ts";
import { errorMessage } from "../error-text.ts";

function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`Missing ${name}`);
	return value;
}

async function main(): Promise<void> {
	const workspaceRoot = resolve(
		process.env.PIG_RUNNER_WORKSPACE_ROOT?.trim() || "./data/runner",
	);
	const logger = createLogger("info");
	const stale = legacyRepoListWarning(process.env.PIG_RUNNER_REPOS);
	if (stale) {
		logger.warn(stale, {
			hint: "Set PIG_REPOS on the Worker to narrow what this instance serves",
		});
	}
	// Fail here rather than inside the socket loop: the URL becomes a WebSocket
	// endpoint, and a wrong scheme would otherwise look like a repository that
	// silently stopped being served.
	const parsed = parseRunnerUrl(required("PIG_RUNNER_URL"));
	if ("error" in parsed) throw new Error(parsed.error);
	const pigUrl = parsed.url;
	const token = required("PIG_RUNNER_TOKEN");
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	// The Worker owns which repositories this runner serves, so installing PiG on
	// another repository needs no change here.
	await runRunnerSession({
		pigUrl,
		token,
		listRepos: () => fetchServedRepos({ pigUrl, token, signal: controller.signal }),
		workspaceRoot,
		logger,
		signal: controller.signal,
	});
}

main().catch((error) => {
	process.stderr.write(`${errorMessage(error)}\n`);
	process.exit(1);
});
