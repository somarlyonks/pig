import { ILINK_DEFAULT_BASE_URL, IlinkClient } from "../protocol.ts";
import { runIlinkLogin } from "./login.ts";
import { IlinkWorkerClient } from "./worker-client.ts";
import { errorMessage } from "../../error-text.ts";

function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`Missing required environment variable ${name}`);
	return value;
}

async function main(): Promise<void> {
	const workerUrl = required("PIG_ILINK_WORKER_URL");
	const secret = required("PIG_ILINK_SECRET");
	const account = process.env.PIG_ILINK_ACCOUNT?.trim() || "default";
	const baseUrl = process.env.PIG_ILINK_BASE_URL?.trim() || ILINK_DEFAULT_BASE_URL;
	const channelVersion = process.env.PIG_ILINK_CHANNEL_VERSION?.trim() || undefined;

	const stop = new AbortController();
	process.on("SIGINT", () => stop.abort());
	process.on("SIGTERM", () => stop.abort());

	const client = new IlinkClient({
		baseUrl,
		...(channelVersion ? { channelVersion } : {}),
	});
	const worker = new IlinkWorkerClient({ workerUrl, secret, account });

	const result = await runIlinkLogin({
		client,
		worker,
		signal: stop.signal,
		onQrCode: (qr, attempt) => {
			process.stdout.write(
				`\n[attempt ${attempt}] Scan this WeChat QR link to bind account "${account}":\n${qr.qrcodeImageContent}\n\nWaiting for scan...\n`,
			);
		},
		onScanned: () => {
			process.stdout.write("QR code scanned. Confirm the login on your phone...\n");
		},
		onExpired: (attempt) => {
			process.stdout.write(`QR code ${attempt} expired. Requesting a new one...\n`);
		},
	});

	process.stdout.write(
		`Login confirmed and stored in durable host (${workerUrl}) for account "${account}".\n`,
	);
	process.stdout.write(
		`botId=${result.credentials.botId ?? "(none)"} owner=${result.credentials.ownerUserId ?? "(none)"} baseUrl=${result.credentials.baseUrl}\n`,
	);
}

main().catch((error) => {
	process.stderr.write(`${errorMessage(error)}\n`);
	process.exit(1);
});
