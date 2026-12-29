const WEBHOOK_SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/;

export function parseWebhookSignatureHeader(signature: string | null): string | null {
	if (!signature) return null;
	const match = WEBHOOK_SIGNATURE_PATTERN.exec(signature.trim());
	return match?.[1] ?? null;
}

export function hasValidWebhookSignatureHeader(signature: string | null): boolean {
	return parseWebhookSignatureHeader(signature) !== null;
}

export async function verifyWebhookSignatureWebCrypto(
	secret: string,
	body: ArrayBuffer,
	signature: string | null,
): Promise<boolean> {
	if (!secret) return false;
	const signatureHex = parseWebhookSignatureHeader(signature);
	if (!signatureHex) return false;
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
	let hex = "";
	for (const byte of digest) {
		hex += byte.toString(16).padStart(2, "0");
	}
	let difference = 0;
	for (let index = 0; index < hex.length; index += 1) {
		difference |= hex.charCodeAt(index) ^ signatureHex.charCodeAt(index);
	}
	return difference === 0;
}
