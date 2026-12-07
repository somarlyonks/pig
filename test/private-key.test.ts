import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createPrivateKey, sign } from "node:crypto";
import { isPkcs1Key, normalizePrivateKey } from "../src/github/private-key.ts";

function pkcs1Pair(): { publicKey: string; privateKey: string } {
	const { publicKey, privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		publicKeyEncoding: { type: "spki", format: "pem" },
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
	});
	return { publicKey, privateKey };
}

test("wraps a PKCS#1 key into PKCS#8 that node can parse", () => {
	const { privateKey } = pkcs1Pair();
	assert.equal(isPkcs1Key(privateKey), true);

	const normalized = normalizePrivateKey(privateKey);
	assert.match(normalized, /^-----BEGIN PRIVATE KEY-----/);
	assert.match(normalized, /-----END PRIVATE KEY-----$/);

	const parsed = createPrivateKey({ key: normalized, format: "pem", type: "pkcs8" });
	assert.equal(parsed.asymmetricKeyType, "rsa");
	assert.equal(parsed.asymmetricKeyDetails?.modulusLength, 2048);

	// A PKCS#8 key is what WebCrypto needs, and it must produce a real signature.
	const signature = sign("sha256", Buffer.from("payload"), parsed);
	assert.equal(signature.length, 256);
});

test("leaves an already-PKCS#8 key untouched", () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	assert.equal(isPkcs1Key(privateKey as unknown as string), false);
	assert.equal(normalizePrivateKey(privateKey as unknown as string), (privateKey as unknown as string).trim());
});

test("passes through values that are not a key at all", () => {
	assert.equal(normalizePrivateKey("not-a-key"), "not-a-key");
	assert.equal(isPkcs1Key("not-a-key"), false);
});
