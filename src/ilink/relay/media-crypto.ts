import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
	ILINK_DEFAULT_CDN_URL,
	IlinkItemType,
	type IlinkRawItem,
	type IlinkRawMessage,
} from "../protocol.ts";

export interface RawMediaDescriptor {
	kind: string;
	encryptQueryParam: string | null;
	fullUrl: string | null;
	aesKey: Buffer | null;
	fileName: string | null;
	contentType: string;
}

const TRUSTED_MEDIA_HOSTS = new Set([
	"novac2c.cdn.weixin.qq.com",
	"res.wx.qq.com",
	"mmbiz.qpic.cn",
	"mmbiz.qlogo.cn",
	"wx.qlogo.cn",
	"thirdwx.qlogo.cn",
]);
const MAX_MEDIA_REDIRECTS = 3;
export const DEFAULT_MAX_MEDIA_BYTES = 20 * 1024 * 1024;

export function isTrustedIlinkMediaUrl(
	url: string,
	cdnBaseUrl = ILINK_DEFAULT_CDN_URL,
): boolean {
	let parsed: URL;
	let cdnOrigin: string;
	try {
		parsed = new URL(url);
		cdnOrigin = new URL(cdnBaseUrl).origin;
	} catch {
		return false;
	}
	if (parsed.origin === cdnOrigin) return true;
	return parsed.protocol === "https:" && parsed.port === "" && TRUSTED_MEDIA_HOSTS.has(parsed.hostname);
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
		const param = item.image_item?.media?.encrypt_query_param?.trim() || null;
		const fullUrl = item.image_item?.media?.full_url?.trim() || null;
		const keyRaw = item.image_item?.aeskey ?? item.image_item?.media?.aes_key;
		const aesKey = keyRaw ? parseIlinkAesKey(keyRaw) : null;
		if ((!param && !fullUrl) || (keyRaw && !aesKey)) return null;
		return {
			kind: "image",
			encryptQueryParam: param,
			fullUrl,
			aesKey,
			fileName: null,
			contentType: "image/jpeg",
		};
	}
	if (item.type === IlinkItemType.voice) {
		const param = item.voice_item?.media?.encrypt_query_param?.trim() || null;
		const fullUrl = item.voice_item?.media?.full_url?.trim() || null;
		const keyRaw = item.voice_item?.media?.aes_key;
		const aesKey = keyRaw ? parseIlinkAesKey(keyRaw) : null;
		if ((!param && !fullUrl) || (keyRaw && !aesKey)) return null;
		return {
			kind: "voice",
			encryptQueryParam: param,
			fullUrl,
			aesKey,
			fileName: null,
			contentType: "audio/silk",
		};
	}
	if (item.type === IlinkItemType.file) {
		const param = item.file_item?.media?.encrypt_query_param?.trim() || null;
		const fullUrl = item.file_item?.media?.full_url?.trim() || null;
		const keyRaw = item.file_item?.media?.aes_key;
		const aesKey = keyRaw ? parseIlinkAesKey(keyRaw) : null;
		if ((!param && !fullUrl) || (keyRaw && !aesKey)) return null;
		return {
			kind: "file",
			encryptQueryParam: param,
			fullUrl,
			aesKey,
			fileName: item.file_item?.file_name?.trim() || null,
			contentType: "application/octet-stream",
		};
	}
	if (item.type === IlinkItemType.video) {
		const param = item.video_item?.media?.encrypt_query_param?.trim() || null;
		const fullUrl = item.video_item?.media?.full_url?.trim() || null;
		const keyRaw = item.video_item?.media?.aes_key;
		const aesKey = keyRaw ? parseIlinkAesKey(keyRaw) : null;
		if ((!param && !fullUrl) || (keyRaw && !aesKey)) return null;
		return {
			kind: "video",
			encryptQueryParam: param,
			fullUrl,
			aesKey,
			fileName: null,
			contentType: "video/mp4",
		};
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

export function detectMediaFormat(
	bytes: Uint8Array,
	kind: string,
	fileName: string | null,
): { contentType: string; ext: string } {
	if (bytes.length >= 4) {
		if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
			return { contentType: "image/png", ext: "png" };
		}
		if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
			return { contentType: "image/jpeg", ext: "jpg" };
		}
		if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
			return { contentType: "image/gif", ext: "gif" };
		}
		if (
			bytes.length >= 12 &&
			bytes[0] === 0x52 &&
			bytes[1] === 0x49 &&
			bytes[2] === 0x46 &&
			bytes[3] === 0x46 &&
			bytes[8] === 0x57 &&
			bytes[9] === 0x45 &&
			bytes[10] === 0x42 &&
			bytes[11] === 0x50
		) {
			return { contentType: "image/webp", ext: "webp" };
		}
		if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
			return { contentType: "application/pdf", ext: "pdf" };
		}
	}
	if (kind === "image") return { contentType: "image/jpeg", ext: "jpg" };
	if (kind === "voice") return { contentType: "audio/silk", ext: "silk" };
	if (kind === "video") return { contentType: "video/mp4", ext: "mp4" };
	const dot = fileName?.lastIndexOf(".") ?? -1;
	const ext =
		fileName && dot > 0 && dot < fileName.length - 1
			? fileName.slice(dot + 1).replace(/[^A-Za-z0-9]/g, "").slice(0, 12).toLowerCase()
			: "";
	return { contentType: "application/octet-stream", ext: ext || "bin" };
}

/**
 * Generates an unguessable 128-bit object key so media served from a public R2
 * custom domain (e.g. `pig.r2.somarl.com`) cannot be enumerated.
 */
export function randomMediaKey(index: number, ext: string): string {
	const safeExt = ext.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "bin";
	return `${randomBytes(16).toString("hex")}-${index}.${safeExt}`;
}

async function readBoundedResponse(
	response: Response,
	maxBytes: number,
	onOverflow: () => void,
): Promise<Uint8Array> {
	if (!response.body) {
		const payload = new Uint8Array(await response.arrayBuffer());
		if (payload.byteLength > maxBytes) {
			onOverflow();
			throw new Error(`iLink CDN media exceeds maximum size (${payload.byteLength} > ${maxBytes} bytes)`);
		}
		return payload;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel().catch(() => {});
				onOverflow();
				throw new Error(`iLink CDN media exceeds maximum size (> ${maxBytes} bytes)`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, totalBytes);
}

export async function downloadAndDecryptMedia(
	descriptor: RawMediaDescriptor,
	options: { cdnBaseUrl?: string; fetch?: typeof fetch; signal?: AbortSignal; maxBytes?: number } = {},
): Promise<Buffer> {
	const fetchImpl = options.fetch ?? fetch;
	const cdnBaseUrl = options.cdnBaseUrl ?? ILINK_DEFAULT_CDN_URL;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_MEDIA_BYTES;
	if (!Number.isFinite(maxBytes) || maxBytes < 0) {
		throw new Error("iLink media maxBytes must be a non-negative finite number");
	}
	let url =
		descriptor.fullUrl ||
		(descriptor.encryptQueryParam
			? ilinkCdnDownloadUrl(descriptor.encryptQueryParam, cdnBaseUrl)
			: "");
	if (!url) {
		throw new Error("iLink media descriptor has no download URL");
	}
	const controller = new AbortController();
	const onAbort = () => controller.abort(options.signal?.reason);
	if (options.signal) {
		if (options.signal.aborted) {
			controller.abort(options.signal.reason);
		} else {
			options.signal.addEventListener("abort", onAbort, { once: true });
		}
	}
	try {
		let response: Response;
		for (let hops = 0; ; hops += 1) {
			if (!isTrustedIlinkMediaUrl(url, cdnBaseUrl)) {
				throw new Error(`Untrusted iLink CDN media URL: ${url}`);
			}
			response = await fetchImpl(url, {
				method: "GET",
				redirect: "manual",
				signal: controller.signal,
			});
			const location = response.headers.get("location");
			if (response.status < 300 || response.status >= 400 || !location) break;
			await response.body?.cancel().catch(() => {});
			if (hops >= MAX_MEDIA_REDIRECTS) {
				throw new Error("iLink CDN redirected too many times");
			}
			url = new URL(location, url).href;
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new Error(`CDN download failed (${response.status})`);
		}
		const contentLengthHeader = response.headers.get("content-length");
		if (contentLengthHeader !== null && contentLengthHeader.trim() !== "") {
			const contentLength = Number(contentLengthHeader);
			if (Number.isFinite(contentLength) && contentLength > maxBytes) {
				await response.body?.cancel().catch(() => {});
				controller.abort();
				throw new Error(
					`iLink CDN media exceeds maximum size (${contentLength} > ${maxBytes} bytes)`,
				);
			}
		}
		const payload = await readBoundedResponse(response, maxBytes, () => controller.abort());
		return descriptor.aesKey ? decryptIlinkMedia(payload, descriptor.aesKey) : Buffer.from(payload);
	} finally {
		options.signal?.removeEventListener("abort", onAbort);
	}
}
