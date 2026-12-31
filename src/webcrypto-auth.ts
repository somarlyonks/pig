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

/** Length-hiding constant-time string comparison via SHA-256 digests. */
export async function constantTimeEquals(provided: string, expected: string): Promise<boolean> {
	const [aBuf, bBuf] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(provided)),
		crypto.subtle.digest("SHA-256", encoder.encode(expected)),
	]);
	const a = new Uint8Array(aBuf);
	const b = new Uint8Array(bBuf);
	let diff = 0;
	for (let index = 0; index < a.length; index += 1) {
		diff |= a[index]! ^ b[index]!;
	}
	return diff === 0;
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
