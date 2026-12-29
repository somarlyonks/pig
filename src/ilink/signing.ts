/**
 * Request signing between the iLink relay and the durable host, in both
 * directions. Works with WebCrypto, so the same code runs in Node and Workers.
 */

export const ILINK_SIGNATURE_HEADER = "x-pig-ilink-signature";
export const ILINK_TIMESTAMP_HEADER = "x-pig-ilink-timestamp";
export const ILINK_MAX_SKEW_MS = 5 * 60_000;

export interface SignedRequestParts {
	method: string;
	/** Path plus query string, exactly as the receiver sees it. */
	path: string;
	body: string | Uint8Array;
	timestamp: number;
}

const encoder = new TextEncoder();

function canonicalBytes(parts: SignedRequestParts): Uint8Array<ArrayBuffer> {
	const prefix = encoder.encode(
		`${parts.timestamp}\n${parts.method.toUpperCase()}\n${parts.path}\n`,
	);
	const payload = typeof parts.body === "string" ? encoder.encode(parts.body) : parts.body;
	const combined = new Uint8Array(prefix.byteLength + payload.byteLength);
	combined.set(prefix, 0);
	combined.set(payload, prefix.byteLength);
	return combined;
}

async function hmacHex(secret: string, message: Uint8Array<ArrayBuffer>): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
	let hex = "";
	for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

function constantTimeEquals(left: string, right: string): boolean {
	if (left.length !== right.length) return false;
	let difference = 0;
	for (let index = 0; index < left.length; index += 1) {
		difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
	}
	return difference === 0;
}

export async function signIlinkRequest(secret: string, parts: SignedRequestParts): Promise<string> {
	return `sha256=${await hmacHex(secret, canonicalBytes(parts))}`;
}

export async function signedIlinkHeaders(
	secret: string,
	parts: Omit<SignedRequestParts, "timestamp">,
	now: number,
): Promise<Record<string, string>> {
	return {
		[ILINK_TIMESTAMP_HEADER]: String(now),
		[ILINK_SIGNATURE_HEADER]: await signIlinkRequest(secret, { ...parts, timestamp: now }),
	};
}

const ILINK_TIMESTAMP_PATTERN = /^\d{1,16}$/;
const ILINK_SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/;

export interface ValidatedIlinkHeaders {
	timestamp: number;
	signatureHex: string;
}

export function validateIlinkRequestHeaders(input: {
	timestamp: string | null;
	signature: string | null;
	now: number;
}): ValidatedIlinkHeaders | null {
	if (!input.timestamp || !input.signature) return null;
	if (!ILINK_TIMESTAMP_PATTERN.test(input.timestamp)) return null;
	const timestamp = Number(input.timestamp);
	if (Math.abs(input.now - timestamp) > ILINK_MAX_SKEW_MS) return null;
	const match = ILINK_SIGNATURE_PATTERN.exec(input.signature.trim());
	if (!match?.[1]) return null;
	return { timestamp, signatureHex: match[1] };
}

export function hasValidIlinkRequestHeaders(input: {
	timestamp: string | null;
	signature: string | null;
	now: number;
}): boolean {
	return validateIlinkRequestHeaders(input) !== null;
}

export async function verifyIlinkRequest(
	secret: string,
	input: {
		method: string;
		path: string;
		body: string | Uint8Array;
		timestamp: string | null;
		signature: string | null;
		now: number;
	},
): Promise<boolean> {
	if (!secret) return false;
	const headers = validateIlinkRequestHeaders(input);
	if (!headers) return false;
	const expected = await hmacHex(
		secret,
		canonicalBytes({
			method: input.method,
			path: input.path,
			body: input.body,
			timestamp: headers.timestamp,
		}),
	);
	return constantTimeEquals(expected, headers.signatureHex);
}
