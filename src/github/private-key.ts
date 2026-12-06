/**
 * GitHub hands out PKCS#1 keys (`BEGIN RSA PRIVATE KEY`), but the Workers
 * runtime signs with WebCrypto, which only accepts PKCS#8. Rather than make an
 * operator convert the file by hand, wrap PKCS#1 in the PKCS#8 envelope:
 *
 *   PrivateKeyInfo ::= SEQUENCE {
 *     version             INTEGER (0),
 *     algorithmIdentifier SEQUENCE { rsaEncryption OID, NULL },
 *     privateKey          OCTET STRING containing the PKCS#1 RSAPrivateKey
 *   }
 */
const PKCS8_ALGORITHM_IDENTIFIER = [
	0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];

const PKCS8_VERSION = [0x02, 0x01, 0x00];

function derLength(length: number): number[] {
	if (length < 0x80) return [length];
	const bytes: number[] = [];
	let remaining = length;
	while (remaining > 0) {
		bytes.unshift(remaining & 0xff);
		remaining >>= 8;
	}
	return [0x80 | bytes.length, ...bytes];
}

function concat(parts: number[][]): number[] {
	return parts.flat();
}

function pemBody(pem: string): string {
	return pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
}

function decodeBase64(value: string): Uint8Array {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

function wrapInPkcs8(pkcs1: Uint8Array): Uint8Array {
	const octetString = concat([
		[0x04],
		derLength(pkcs1.length),
		Array.from(pkcs1),
	]);
	const body = concat([PKCS8_VERSION, PKCS8_ALGORITHM_IDENTIFIER, octetString]);
	const sequence = concat([[0x30], derLength(body.length), body]);
	return new Uint8Array(sequence);
}

/** Returns a key the Workers WebCrypto signer accepts, unchanged when already PKCS#8. */
export function normalizePrivateKey(pem: string): string {
	const trimmed = pem.trim();
	if (trimmed.includes("BEGIN PRIVATE KEY")) return trimmed;
	if (!trimmed.includes("BEGIN RSA PRIVATE KEY")) return trimmed;
	const pkcs1 = decodeBase64(pemBody(trimmed));
	const body = encodeBase64(wrapInPkcs8(pkcs1)).replace(/(.{64})/g, "$1\n").trimEnd();
	return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
}

/** True when the value is a PKCS#1 RSA key that Workers cannot sign with. */
export function isPkcs1Key(pem: string): boolean {
	return pem.includes("BEGIN RSA PRIVATE KEY");
}
