import { errorMessage } from "../../error-text.ts";
import type { Logger } from "../../logger.ts";
import {
	MAX_INBOUND_MEDIA_ITEMS,
	type IlinkInboundMessage,
	type IlinkMediaRef,
} from "../messages.ts";
import {
	detectMediaFormat,
	downloadAndDecryptMedia,
	extractRawMedia,
	randomMediaKey,
} from "./media-crypto.ts";
import type { IlinkWorkerClient } from "./worker-client.ts";

export const DEFAULT_MEDIA_CONCURRENCY = 4;

export interface InboundMediaEntry {
	raw: Parameters<typeof extractRawMedia>[0];
	message: IlinkInboundMessage;
}

export interface BridgeInboundMediaOptions {
	putMedia: IlinkWorkerClient["putMedia"];
	logger: Logger;
	signal: AbortSignal;
	mediaConcurrency: number;
	cdnBaseUrl?: string;
	fetch?: typeof fetch;
}

export function normalizeMediaConcurrency(value: number | undefined): number {
	return Math.max(
		1,
		Math.floor(value !== undefined && Number.isFinite(value) ? value : DEFAULT_MEDIA_CONCURRENCY),
	);
}

export async function runWithConcurrency<T>(
	items: readonly T[],
	limit: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	if (items.length === 0) return;
	let nextIndex = 0;
	const concurrency = Math.min(Math.max(1, limit), items.length);
	await Promise.all(
		Array.from({ length: concurrency }, async () => {
			while (nextIndex < items.length) {
				const currentIndex = nextIndex;
				nextIndex += 1;
				const item = items[currentIndex];
				if (item !== undefined) {
					await worker(item);
				}
			}
		}),
	);
}

export async function bridgeInboundMedia(
	entries: ReadonlyArray<InboundMediaEntry>,
	options: BridgeInboundMediaOptions,
): Promise<void> {
	const tasks: Array<{
		messageId: string;
		descriptor: ReturnType<typeof extractRawMedia>[number];
		attachmentIndex: number;
		slots: Array<IlinkMediaRef | null>;
	}> = [];
	const perMessageSlots: Array<{
		message: IlinkInboundMessage;
		slots: Array<IlinkMediaRef | null>;
	}> = [];

	for (const { raw, message } of entries) {
		const descriptors = extractRawMedia(raw).slice(0, MAX_INBOUND_MEDIA_ITEMS);
		if (descriptors.length === 0) continue;
		const slots: Array<IlinkMediaRef | null> = Array.from(
			{ length: descriptors.length },
			() => null,
		);
		perMessageSlots.push({ message, slots });
		for (const [attachmentIndex, descriptor] of descriptors.entries()) {
			tasks.push({
				messageId: message.messageId,
				descriptor,
				attachmentIndex,
				slots,
			});
		}
	}

	await runWithConcurrency(tasks, options.mediaConcurrency, async (task) => {
		if (options.signal.aborted) return;
		try {
			const plaintext = await downloadAndDecryptMedia(task.descriptor, {
				...(options.cdnBaseUrl ? { cdnBaseUrl: options.cdnBaseUrl } : {}),
				...(options.fetch ? { fetch: options.fetch } : {}),
				signal: options.signal,
			});
			const format = detectMediaFormat(
				plaintext,
				task.descriptor.kind,
				task.descriptor.fileName,
			);
			const uploaded = await options.putMedia(
				randomMediaKey(task.attachmentIndex, format.ext),
				plaintext,
				format.contentType,
			);
			task.slots[task.attachmentIndex] = {
				key: uploaded.key,
				kind: task.descriptor.kind,
				fileName: task.descriptor.fileName,
				contentType: format.contentType,
				size: uploaded.size,
			};
		} catch (error) {
			if (options.signal.aborted) return;
			options.logger.warn("Could not bridge inbound iLink media; keeping text placeholder", {
				messageId: task.messageId,
				kind: task.descriptor.kind,
				error: errorMessage(error),
			});
		}
	});

	for (const { message, slots } of perMessageSlots) {
		const media = slots.filter((ref): ref is IlinkMediaRef => ref !== null);
		if (media.length > 0) message.media = media;
	}
}
