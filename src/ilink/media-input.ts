import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { UserInput } from "@earendil-works/pi-durable";
import { readBoundedStream } from "../bounded-body.ts";
import { errorMessage } from "../error-text.ts";
import type { Logger } from "../logger.ts";
import type { IlinkMediaObject, IlinkMediaStore } from "./contracts.ts";
import type { IlinkMediaRef } from "./messages.ts";
import type { CombinedBatchInput } from "./turn-helpers.ts";

export const MAX_INLINE_IMAGES = 4;
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

export interface IlinkMediaInputDeps {
	media?: IlinkMediaStore | undefined;
	logger: Logger;
}

export function bytesToBase64(buffer: ArrayBuffer): string {
	return Buffer.from(buffer).toString("base64");
}

async function readInlineImageBody(object: IlinkMediaObject): Promise<ArrayBuffer | null> {
	const { body, size } = object;
	if (size !== undefined && (size <= 0 || size > MAX_INLINE_IMAGE_BYTES)) {
		if (!(body instanceof ArrayBuffer)) {
			await body.cancel().catch(() => {});
		}
		return null;
	}
	if (body instanceof ArrayBuffer) {
		return body.byteLength > 0 && body.byteLength <= MAX_INLINE_IMAGE_BYTES ? body : null;
	}
	const result = await readBoundedStream(body, MAX_INLINE_IMAGE_BYTES, {
		declaredLength: size ?? null,
	});
	return result.ok && result.buffer.byteLength > 0 ? result.buffer : null;
}

function filterInlineImageRefs(media: readonly IlinkMediaRef[]): IlinkMediaRef[] {
	return media.filter(
		(ref) =>
			ref.kind === "image" &&
			!(typeof ref.size === "number" && ref.size > MAX_INLINE_IMAGE_BYTES),
	);
}

async function decodeInlineImage(
	ref: IlinkMediaRef,
	result: PromiseSettledResult<IlinkMediaObject | null>,
	logger: Logger,
): Promise<ImageContent | null> {
	if (result.status === "rejected") {
		logger.warn("Could not read WeChat image from R2 for model input", {
			key: ref.key,
			error: errorMessage(result.reason),
		});
		return null;
	}
	const object = result.value;
	if (!object) return null;
	try {
		const body = await readInlineImageBody(object);
		if (!body) return null;
		return {
			type: "image",
			data: bytesToBase64(body),
			mimeType: object.contentType || ref.contentType || "image/jpeg",
		};
	} catch (error) {
		logger.warn("Could not read WeChat image from R2 for model input", {
			key: ref.key,
			error: errorMessage(error),
		});
		return null;
	}
}

async function loadInlineImageBatch(
	mediaStore: IlinkMediaStore,
	candidates: readonly IlinkMediaRef[],
	logger: Logger,
): Promise<ImageContent[]> {
	const results = await Promise.allSettled(
		candidates.map((ref) => Promise.resolve().then(() => mediaStore.get(ref.key))),
	);
	const images: ImageContent[] = [];
	for (let index = 0; index < candidates.length; index += 1) {
		const ref = candidates[index];
		const result = results[index];
		if (!ref || !result) continue;
		const decoded = await decodeInlineImage(ref, result, logger);
		if (decoded) images.push(decoded);
	}
	return images;
}

export async function buildUserInput(
	deps: IlinkMediaInputDeps,
	batch: CombinedBatchInput,
	supportsImage: boolean,
): Promise<UserInput> {
	if (!supportsImage || !deps.media || batch.media.length === 0) {
		return batch.text;
	}
	const imageRefs = filterInlineImageRefs(batch.media);
	if (imageRefs.length === 0) {
		return batch.text;
	}
	const images: ImageContent[] = [];
	for (let cursor = 0; images.length < MAX_INLINE_IMAGES && cursor < imageRefs.length; ) {
		const candidates = imageRefs.slice(cursor, cursor + (MAX_INLINE_IMAGES - images.length));
		cursor += candidates.length;
		images.push(...(await loadInlineImageBatch(deps.media, candidates, deps.logger)));
	}
	if (images.length === 0) return batch.text;
	const parts: (TextContent | ImageContent)[] = [{ type: "text", text: batch.text }, ...images];
	return parts;
}
