import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readBoundedRequestBody } from "../../bounded-body.ts";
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

interface MediaFormat {
	readonly contentType: string;
	readonly ext: string;
}

type MediaKind = "image" | "voice" | "video" | "file";

const DEFAULT_MEDIA_FORMATS: Record<MediaKind, MediaFormat> = {
	image: { contentType: "image/jpeg", ext: "jpg" },
	voice: { contentType: "audio/silk", ext: "silk" },
	video: { contentType: "video/mp4", ext: "mp4" },
	file: { contentType: "application/octet-stream", ext: "bin" },
};

interface MagicSignature {
	readonly minLength?: number;
	readonly chunks: ReadonlyArray<readonly [offset: number, bytes: readonly number[]]>;
	readonly format: MediaFormat;
}

const MAGIC_SIGNATURES: readonly MagicSignature[] = [
	{ chunks: [[0, [0x89, 0x50, 0x4e, 0x47]]], format: { contentType: "image/png", ext: "png" } },
	{ minLength: 4, chunks: [[0, [0xff, 0xd8, 0xff]]], format: { contentType: "image/jpeg", ext: "jpg" } },
	{ chunks: [[0, [0x47, 0x49, 0x46, 0x38]]], format: { contentType: "image/gif", ext: "gif" } },
	{
		chunks: [
			[0, [0x52, 0x49, 0x46, 0x46]],
			[8, [0x57, 0x45, 0x42, 0x50]],
		],
		format: { contentType: "image/webp", ext: "webp" },
	},
	{ chunks: [[0, [0x25, 0x50, 0x44, 0x46]]], format: { contentType: "application/pdf", ext: "pdf" } },
];

function matchesSignature(bytes: Uint8Array, signature: MagicSignature): boolean {
	if (signature.minLength !== undefined && bytes.length < signature.minLength) return false;
	return signature.chunks.every(
		([offset, expected]) =>
			bytes.length >= offset + expected.length &&
			expected.every((value, i) => bytes[offset + i] === value),
	);
}

function sanitizeMediaExtension(ext: string): string {
	return ext.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
}

function descriptorFromItem(item: IlinkRawItem): RawMediaDescriptor | null {
	let spec: {
		kind: MediaKind;
		media: { encrypt_query_param?: string; full_url?: string; aes_key?: string } | undefined;
		keyRaw: string | undefined;
		fileName: string | null;
	};
	switch (item.type) {
		case IlinkItemType.image:
			spec = {
				kind: "image",
				media: item.image_item?.media,
				keyRaw: item.image_item?.aeskey ?? item.image_item?.media?.aes_key,
				fileName: null,
			};
			break;
		case IlinkItemType.voice:
			spec = {
				kind: "voice",
				media: item.voice_item?.media,
				keyRaw: item.voice_item?.media?.aes_key,
				fileName: null,
			};
			break;
		case IlinkItemType.file:
			spec = {
				kind: "file",
				media: item.file_item?.media,
				keyRaw: item.file_item?.media?.aes_key,
				fileName: item.file_item?.file_name?.trim() || null,
			};
			break;
		case IlinkItemType.video:
			spec = {
				kind: "video",
				media: item.video_item?.media,
				keyRaw: item.video_item?.media?.aes_key,
				fileName: null,
			};
			break;
		default:
			return null;
	}
	const encryptQueryParam = spec.media?.encrypt_query_param?.trim() || null;
	const fullUrl = spec.media?.full_url?.trim() || null;
	const aesKey = spec.keyRaw ? parseIlinkAesKey(spec.keyRaw) : null;
	if ((!encryptQueryParam && !fullUrl) || (spec.keyRaw && !aesKey)) return null;
	return {
		kind: spec.kind,
		encryptQueryParam,
		fullUrl,
		aesKey,
		fileName: spec.fileName,
		contentType: DEFAULT_MEDIA_FORMATS[spec.kind].contentType,
	};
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
	const matched = MAGIC_SIGNATURES.find((signature) => matchesSignature(bytes, signature));
	if (matched) return { ...matched.format };
	if (kind === "image" || kind === "voice" || kind === "video") {
		return { ...DEFAULT_MEDIA_FORMATS[kind] };
	}
	const dot = fileName?.lastIndexOf(".") ?? -1;
	const ext =
		fileName && dot > 0 && dot < fileName.length - 1
			? sanitizeMediaExtension(fileName.slice(dot + 1)).toLowerCase()
			: "";
	return {
		contentType: DEFAULT_MEDIA_FORMATS.file.contentType,
		ext: ext || DEFAULT_MEDIA_FORMATS.file.ext,
	};
}

/**
 * Generates an unguessable 128-bit object key so media served from a public R2
 * custom domain (e.g. `pig.r2.somarl.com`) cannot be enumerated.
 */
export function randomMediaKey(index: number, ext: string): string {
	const safeExt = sanitizeMediaExtension(ext) || DEFAULT_MEDIA_FORMATS.file.ext;
	return `${randomBytes(16).toString("hex")}-${index}.${safeExt}`;
}

function resolveMediaDownloadUrl(descriptor: RawMediaDescriptor, cdnBaseUrl: string): string {
	const url =
		descriptor.fullUrl ||
		(descriptor.encryptQueryParam
			? ilinkCdnDownloadUrl(descriptor.encryptQueryParam, cdnBaseUrl)
			: "");
	if (!url) {
		throw new Error("iLink media descriptor has no download URL");
	}
	return url;
}

async function fetchTrustedMedia(
	initialUrl: string,
	cdnBaseUrl: string,
	fetchImpl: typeof fetch,
	signal: AbortSignal,
): Promise<Response> {
	let url = initialUrl;
	for (let hops = 0; ; hops += 1) {
		if (!isTrustedIlinkMediaUrl(url, cdnBaseUrl)) {
			throw new Error(`Untrusted iLink CDN media URL: ${url}`);
		}
		const response = await fetchImpl(url, {
			method: "GET",
			redirect: "manual",
			signal,
		});
		const location = response.headers.get("location");
		if (response.status < 300 || response.status >= 400 || !location) {
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				throw new Error(`CDN download failed (${response.status})`);
			}
			return response;
		}
		await response.body?.cancel().catch(() => {});
		if (hops >= MAX_MEDIA_REDIRECTS) {
			throw new Error("iLink CDN redirected too many times");
		}
		url = new URL(location, url).href;
	}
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
	const url = resolveMediaDownloadUrl(descriptor, cdnBaseUrl);
	const bodyAbort = new AbortController();
	const signal = options.signal ? AbortSignal.any([options.signal, bodyAbort.signal]) : bodyAbort.signal;
	const response = await fetchTrustedMedia(url, cdnBaseUrl, fetchImpl, signal);
	const body = await readBoundedRequestBody(response, maxBytes);
	if (!body.ok) {
		bodyAbort.abort();
		throw new Error(`iLink CDN media exceeds maximum size (> ${maxBytes} bytes)`);
	}
	return descriptor.aesKey
		? decryptIlinkMedia(new Uint8Array(body.buffer), descriptor.aesKey)
		: Buffer.from(body.buffer);
}
