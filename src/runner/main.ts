import { resolve } from "node:path";
import { createLogger } from "../logger.ts";
import { startRunnerServer } from "./server.ts";
import { runRunnerSession } from "./session.ts";

function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`Missing ${name}`);
	return value;
}

function transport(): "inbound" | "outbound" {
	const value = process.env.PIG_RUNNER_TRANSPORT?.trim().toLowerCase();
	if (value === "inbound" || value === "outbound") return value;
	if (value !== undefined && value !== "") {
		throw new Error("PIG_RUNNER_TRANSPORT must be inbound or outbound");
	}
	return process.env.PIG_RUNNER_URL ? "outbound" : "inbound";
}

async function main(): Promise<void> {
	const workspaceRoot = resolve(
		process.env.PIG_RUNNER_WORKSPACE_ROOT?.trim() || "./data/runner",
	);
	const logger = createLogger("info");
	const mode = transport();
	if (mode === "outbound") {
		const pigUrl = process.env.PIG_RUNNER_URL?.trim();
		if (!pigUrl) throw new Error("Set PIG_RUNNER_URL for an outbound runner");
		const repos = (process.env.PIG_RUNNER_REPOS ?? "")
			.split(",")
			.map((entry) => entry.trim())
			.filter((entry) => entry.includes("/"));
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
			logger,
			signal: controller.signal,
		});
		return;
	}

	const port = Number(process.env.PIG_RUNNER_PORT ?? 8790);
	if (!Number.isInteger(port) || port <= 0) {
		throw new Error("PIG_RUNNER_PORT must be a positive integer");
	}
	const pigUrl = process.env.PIG_RUNNER_MODEL_PROXY_URL?.trim() || process.env.PIG_RUNNER_URL?.trim();
	if (!pigUrl) {
		logger.warn(
			"Inbound runner started without PIG_RUNNER_MODEL_PROXY_URL or PIG_RUNNER_URL; model briefs will fail until a Worker proxy URL is configured",
		);
	}
	const runner = await startRunnerServer({
		port,
		token: required("PIG_RUNNER_TOKEN"),
		workspaceRoot,
		logger,
		...(pigUrl ? { pigUrl } : {}),
	});
	console.log(`PiG runner listening on :${runner.port}`);
	const shutdown = async () => {
		await runner.close();
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());
}

main().catch((error) => {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
