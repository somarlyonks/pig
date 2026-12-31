/**
 * Workers- and Node-safe WebCrypto HMAC-SHA256 and constant-time token helpers.
 */

const encoder = new TextEncoder();

/** Compares two secrets without leaking their content through timing. */
export function tokenEquals(provided: string, expected: string): boolean {
	if (provided.length !== expected.length) return false;
	let difference = 0;
	for (let index = 0; index < provided.length; index += 1) {
		difference |= provided.charCodeAt(index) ^ expected.charCodeAt(index);
	}
	return difference === 0;
}

export function bearerEquals(authorization: string | null | undefined, expected: string): boolean {
	if (!authorization?.startsWith("Bearer ")) return false;
	return tokenEquals(authorization.slice("Bearer ".length).trim(), expected);
}

export async function hmacSha256Hex(
	secret: string,
	message: ArrayBuffer | Uint8Array<ArrayBuffer>,
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
	let hex = "";
	for (const byte of digest) {
		hex += byte.toString(16).padStart(2, "0");
	}
	return hex;
}
