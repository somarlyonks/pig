import {
	ILINK_DEFAULT_BASE_URL,
	type IlinkClient,
	type IlinkQrCode,
} from "../protocol.ts";
import type { IlinkCredentialsInput } from "../runtime.ts";
import type { IlinkWorkerClient } from "./worker-client.ts";

export interface IlinkLoginOptions {
	client: IlinkClient;
	worker: IlinkWorkerClient;
	onQrCode: (qr: IlinkQrCode, attempt: number) => void;
	onScanned?: () => void;
	onExpired?: (attempt: number) => void;
	maxRefreshes?: number;
	pollDelayMs?: number;
	signal?: AbortSignal;
}

export interface IlinkLoginResult {
	credentials: IlinkCredentialsInput;
	attempts: number;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});
}

/**
 * Runs the interactive QR login against iLink and stores the confirmed bot
 * credentials in the account's Durable Object so the relay stays stateless.
 */
export async function runIlinkLogin(options: IlinkLoginOptions): Promise<IlinkLoginResult> {
	const maxRefreshes = options.maxRefreshes ?? 3;
	const pollDelayMs = options.pollDelayMs ?? 1_000;

	for (let attempt = 1; attempt <= maxRefreshes; attempt += 1) {
		if (options.signal?.aborted) {
			throw new Error("iLink login cancelled");
		}
		const qr = await options.client.getBotQrCode();
		options.onQrCode(qr, attempt);

		let notifiedScanned = false;
		while (!options.signal?.aborted) {
			const status = await options.client.getQrCodeStatus(qr.qrcode, options.signal);
			if (status.status === "confirmed") {
				const credentials: IlinkCredentialsInput = {
					botToken: status.botToken,
					baseUrl: status.baseUrl ?? ILINK_DEFAULT_BASE_URL,
					botId: status.botId,
					ownerUserId: status.userId,
				};
				await options.worker.putCredentials(credentials);
				return { credentials, attempts: attempt };
			}
			if (status.status === "scaned") {
				if (!notifiedScanned) {
					notifiedScanned = true;
					options.onScanned?.();
				}
				await wait(pollDelayMs, options.signal);
				continue;
			}
			if (status.status === "expired") {
				options.onExpired?.(attempt);
				break;
			}
			await wait(pollDelayMs, options.signal);
		}
	}

	if (options.signal?.aborted) {
		throw new Error("iLink login cancelled");
	}
	throw new Error(`iLink QR login expired after ${maxRefreshes} attempts`);
}
