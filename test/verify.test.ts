import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyWebhookSignatureWebCrypto } from "../src/webhooks/verify-webcrypto.ts";

const SECRET = "top-secret";

function toArrayBuffer(text: string): ArrayBuffer {
	const bytes = new TextEncoder().encode(text);
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

const BODY_TEXT = '{"action":"opened","number":42}';
const BODY = toArrayBuffer(BODY_TEXT);

function sign(body: string, secret = SECRET): string {
	return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

test("verifies a valid GitHub signature", async () => {
	assert.equal(await verifyWebhookSignatureWebCrypto(SECRET, BODY, sign(BODY_TEXT)), true);
});

test("rejects missing, malformed, and incorrect signatures", async () => {
	assert.equal(await verifyWebhookSignatureWebCrypto(SECRET, BODY, undefined), false);
	assert.equal(await verifyWebhookSignatureWebCrypto(SECRET, BODY, null), false);
	assert.equal(await verifyWebhookSignatureWebCrypto(SECRET, BODY, ""), false);
	assert.equal(await verifyWebhookSignatureWebCrypto(SECRET, BODY, "sha1=abc"), false);
	assert.equal(
		await verifyWebhookSignatureWebCrypto(SECRET, BODY, sign(BODY_TEXT, "other-secret")),
		false,
	);
	assert.equal(
		await verifyWebhookSignatureWebCrypto(SECRET, toArrayBuffer("tampered"), sign(BODY_TEXT)),
		false,
	);
	assert.equal(
		await verifyWebhookSignatureWebCrypto(SECRET, BODY, sign(BODY_TEXT).toUpperCase()),
		false,
	);
});
