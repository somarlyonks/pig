import { createLogger, isLogLevel } from "../../logger.ts";
import { startRelay } from "./relay.ts";
import { IlinkWorkerClient } from "./worker-client.ts";
import { errorMessage } from "../../error-text.ts";

function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`Missing required environment variable ${name}`);
	return value;
}

function readOptionalPort(raw: string | undefined): number | null {
	const trimmed = raw?.trim();
	if (!trimmed || trimmed.toLowerCase() === "none" || trimmed === "0") return null;
	const port = Number(trimmed);
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		throw new Error("PIG_ILINK_RELAY_PORT must be a valid TCP port or 0/none for outbound mode");
	}
	return port;
}

function readOptionalMediaConcurrency(raw: string | undefined): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	const value = Number(trimmed);
	if (!Number.isInteger(value) || value <= 0) {
		throw new Error("PIG_ILINK_MEDIA_CONCURRENCY must be a positive integer");
	}
	return value;
}

async function main(): Promise<void> {
	const port = readOptionalPort(process.env.PIG_ILINK_RELAY_PORT);
	const host = process.env.PIG_ILINK_RELAY_HOST?.trim() || "0.0.0.0";
	const workerUrl = required("PIG_ILINK_WORKER_URL");
	const secret = required("PIG_ILINK_SECRET");
	const account = process.env.PIG_ILINK_ACCOUNT?.trim() || "default";
	const channelVersion = process.env.PIG_ILINK_CHANNEL_VERSION?.trim() || undefined;
	const cdnBaseUrl = process.env.PIG_ILINK_CDN_URL?.trim() || undefined;
	const mediaConcurrency = readOptionalMediaConcurrency(process.env.PIG_ILINK_MEDIA_CONCURRENCY);
	const rawLevel = process.env.PIG_LOG_LEVEL?.trim();
	const logger = createLogger(isLogLevel(rawLevel) ? rawLevel : "info", {
		service: "ilink-relay",
		account,
	});

	const worker = new IlinkWorkerClient({ workerUrl, secret, account });
	const relay = await startRelay({
		port,
		host,
		secret,
		worker,
		logger,
		...(channelVersion ? { channelVersion } : {}),
		...(cdnBaseUrl ? { cdnBaseUrl } : {}),
		...(mediaConcurrency !== undefined ? { mediaConcurrency } : {}),
	});

	logger.info("iLink relay started", {
		mode: relay.port === null ? "outbound-only" : "http+poll",
		...(relay.port === null ? {} : { host, port: relay.port }),
		workerUrl,
		account,
	});

	let closing = false;
	const shutdown = async () => {
		if (closing) return;
		closing = true;
		logger.info("Shutting down iLink relay");
		await relay.close();
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());
	process.on("SIGHUP", () => {
		logger.info("Reloading iLink relay state on SIGHUP");
		void relay.refreshState().catch((error) => {
			logger.warn("Could not reload iLink relay state", {
				error: errorMessage(error),
			});
		});
	});
}

main().catch((error) => {
	process.stderr.write(`${errorMessage(error)}\n`);
	process.exit(1);
});
