import { resolve } from "node:path";
import { createLogger } from "../logger.ts";
import { parseRepoList } from "../repositories.ts";
import { runRunnerSession } from "./session.ts";

function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`Missing ${name}`);
	return value;
}

async function main(): Promise<void> {
	const workspaceRoot = resolve(
		process.env.PIG_RUNNER_WORKSPACE_ROOT?.trim() || "./data/runner",
	);
	const pigUrl = required("PIG_RUNNER_URL");
	// A runner opens one WebSocket per declared repository and the Worker routes
	// each through the canonical key, so one repository declared twice would open
	// two sockets onto one Durable Object and supersede them forever.
	const repos = parseRepoList(process.env.PIG_RUNNER_REPOS, "PIG_RUNNER_REPOS");
	if (repos.length === 0) {
		throw new Error("Set PIG_RUNNER_REPOS to the repositories this runner serves");
	}
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	await runRunnerSession({
		pigUrl,
		token: required("PIG_RUNNER_TOKEN"),
		repos,
		workspaceRoot,
		logger: createLogger("info"),
		signal: controller.signal,
	});
}

main().catch((error) => {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
