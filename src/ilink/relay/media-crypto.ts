import { createCipheriv, createDecipheriv } from "node:crypto";
import {
	ILINK_DEFAULT_CDN_URL,
	IlinkItemType,
	type IlinkRawItem,
	type IlinkRawMessage,
} from "../protocol.ts";

export interface RawMediaDescriptor {
	kind: string;
	encryptQueryParam: string;
	aesKey: Buffer;
	fileName: string | null;
	contentType: string;
}

/**
 * Parses an iLink AES-128 key. iLink encodes the 16-byte key in three forms
 * depending on the item type: 32-char hex, base64 of 16 raw bytes, or base64
 * of a 32-char ASCII hex string.
 */
export function parseIlinkAesKey(raw: string): Buffer | null {
	const trimmed = raw.trim();
	if (/^[0-9a-fA-F]{32}$/.test(trimmed)) {
		return Buffer.from(trimmed, "hex");
	}
	const decoded = Buffer.from(trimmed, "base64");
	if (decoded.length === 16) return decoded;
	const asText = decoded.toString("ascii");
	if (/^[0-9a-fA-F]{32}$/.test(asText)) {
		return Buffer.from(asText, "hex");
	}
	return null;
}

export function decryptIlinkMedia(ciphertext: Uint8Array, aesKey: Buffer): Buffer {
	if (aesKey.length !== 16) {
		throw new Error("iLink AES-128-ECB key must be 16 bytes");
	}
	const decipher = createDecipheriv("aes-128-ecb", aesKey, null);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptIlinkMedia(plaintext: Uint8Array, aesKey: Buffer): Buffer {
	if (aesKey.length !== 16) {
		throw new Error("iLink AES-128-ECB key must be 16 bytes");
	}
	const cipher = createCipheriv("aes-128-ecb", aesKey, null);
	return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function ilinkCdnDownloadUrl(
	encryptQueryParam: string,
	cdnBaseUrl = ILINK_DEFAULT_CDN_URL,
): string {
	const base = cdnBaseUrl.replace(/\/$/, "");
	return `${base}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`;
}

function descriptorFromItem(item: IlinkRawItem): RawMediaDescriptor | null {
	if (item.type === IlinkItemType.image) {
		const param = item.image_item?.media?.encrypt_query_param?.trim();
		const keyRaw = item.image_item?.aeskey ?? item.image_item?.media?.aes_key;
		const aesKey = keyRaw ? parseIlinkAesKey(keyRaw) : null;
		if (!param || !aesKey) return null;
		return { kind: "image", encryptQueryParam: param, aesKey, fileName: null, contentType: "image/jpeg" };
	}
	if (item.type === IlinkItemType.voice) {
		const param = item.voice_item?.media?.encrypt_query_param?.trim();
		const keyRaw = item.voice_item?.media?.aes_key;
		const aesKey = keyRaw ? parseIlinkAesKey(keyRaw) : null;
		if (!param || !aesKey) return null;
		return { kind: "voice", encryptQueryParam: param, aesKey, fileName: null, contentType: "audio/silk" };
	}
	if (item.type === IlinkItemType.file) {
		const param = item.file_item?.media?.encrypt_query_param?.trim();
		const keyRaw = item.file_item?.media?.aes_key;
		const aesKey = keyRaw ? parseIlinkAesKey(keyRaw) : null;
		if (!param || !aesKey) return null;
		return {
			kind: "file",
			encryptQueryParam: param,
			aesKey,
			fileName: item.file_item?.file_name?.trim() || null,
			contentType: "application/octet-stream",
		};
	}
	if (item.type === IlinkItemType.video) {
		const param = item.video_item?.media?.encrypt_query_param?.trim();
		const keyRaw = item.video_item?.media?.aes_key;
		const aesKey = keyRaw ? parseIlinkAesKey(keyRaw) : null;
		if (!param || !aesKey) return null;
		return { kind: "video", encryptQueryParam: param, aesKey, fileName: null, contentType: "video/mp4" };
	}
	return null;
}

export function extractRawMedia(raw: IlinkRawMessage): RawMediaDescriptor[] {
	const items = Array.isArray(raw.item_list) ? raw.item_list : [];
	const out: RawMediaDescriptor[] = [];
	for (const item of items) {
		const descriptor = descriptorFromItem(item);
		if (descriptor) out.push(descriptor);
	}
	return out;
}

export async function downloadAndDecryptMedia(
	descriptor: RawMediaDescriptor,
	options: { cdnBaseUrl?: string; fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Buffer> {
	const fetchImpl = options.fetch ?? fetch;
	const url = ilinkCdnDownloadUrl(descriptor.encryptQueryParam, options.cdnBaseUrl);
	const response = await fetchImpl(url, {
		method: "GET",
		...(options.signal ? { signal: options.signal } : {}),
	});
	if (!response.ok) {
		throw new Error(`CDN download failed (${response.status})`);
	}
	const ciphertext = new Uint8Array(await response.arrayBuffer());
	return decryptIlinkMedia(ciphertext, descriptor.aesKey);
}
