import { hmacSha256Hex, tokenEquals } from "../webcrypto-auth.ts";

const WEBHOOK_SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/;

export function parseWebhookSignatureHeader(signature: string | null | undefined): string | null {
	if (!signature) return null;
	const match = WEBHOOK_SIGNATURE_PATTERN.exec(signature.trim());
	return match?.[1] ?? null;
}

export function hasValidWebhookSignatureHeader(signature: string | null | undefined): boolean {
	return parseWebhookSignatureHeader(signature) !== null;
}

export async function verifyWebhookSignatureWebCrypto(
	secret: string,
	body: ArrayBuffer,
	signature: string | null | undefined,
): Promise<boolean> {
	if (!secret) return false;
	const signatureHex = parseWebhookSignatureHeader(signature);
	if (!signatureHex) return false;
	const hex = await hmacSha256Hex(secret, body);
	return tokenEquals(hex, signatureHex);
}
