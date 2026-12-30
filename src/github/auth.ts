import { normalizePrivateKey } from "./private-key.ts";

const JWT_IAT_SKEW_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 9 * 60;
const JWT_REFRESH_BUFFER_MS = 60 * 1000;
const INSTALLATION_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const DEFAULT_INSTALLATION_TOKEN_TTL_MS = 50 * 60 * 1000;

const textEncoder = new TextEncoder();

function encodeBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 1) {
		binary += String.fromCharCode(bytes[index]!);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodePemToDer(pem: string): Uint8Array<ArrayBuffer> {
	const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
	const binary = atob(body);
	const buffer = new ArrayBuffer(binary.length);
	const bytes = new Uint8Array(buffer);
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
	const encoded = textEncoder.encode(value);
	const buffer = new ArrayBuffer(encoded.byteLength);
	const copy = new Uint8Array(buffer);
	copy.set(encoded);
	return copy;
}

export interface AppJwtSignerOptions {
	appId: number;
	privateKey: string;
	now?: () => number;
}

export type SigningKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/**
 * Signs GitHub App RS256 JWTs using Web Crypto (`crypto.subtle`).
 *
 * Construction is synchronous and side-effect free: the private key is
 * normalized and imported lazily on the first token request. Only settled
 * values (the imported `CryptoKey` and the signed JWT string) are cached so
 * no unsettled I/O promise is ever shared across Cloudflare Worker requests.
 */
export function createAppJwtSigner(options: AppJwtSignerOptions): () => Promise<string> {
	const now = options.now ?? Date.now;
	let importedKey: SigningKey | null = null;
	let cachedJwt: { token: string; refreshAtMs: number } | null = null;

	async function loadKey(): Promise<SigningKey> {
		if (importedKey) return importedKey;
		const normalizedPem = normalizePrivateKey(options.privateKey);
		const der = decodePemToDer(normalizedPem);
		const key = await crypto.subtle.importKey(
			"pkcs8",
			der,
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["sign"],
		);
		importedKey = key;
		return key;
	}

	return async function getAppJwt(): Promise<string> {
		const nowMs = now();
		if (cachedJwt && nowMs < cachedJwt.refreshAtMs) {
			return cachedJwt.token;
		}

		const key = await loadKey();
		const nowSeconds = Math.floor(nowMs / 1000);
		const iat = nowSeconds - JWT_IAT_SKEW_SECONDS;
		const exp = nowSeconds + JWT_LIFETIME_SECONDS;

		const header = encodeBase64Url(encodeUtf8(JSON.stringify({ alg: "RS256", typ: "JWT" })));
		const payload = encodeBase64Url(
			encodeUtf8(
				JSON.stringify({
					iat,
					exp,
					iss: String(options.appId),
				}),
			),
		);
		const signingInput = `${header}.${payload}`;
		const signature = await crypto.subtle.sign(
			"RSASSA-PKCS1-v1_5",
			key,
			encodeUtf8(signingInput),
		);
		const token = `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`;
		cachedJwt = {
			token,
			refreshAtMs: exp * 1000 - JWT_REFRESH_BUFFER_MS,
		};
		return token;
	};
}

export interface InstallationTokenResponse {
	token?: unknown;
	expires_at?: unknown;
}

export interface InstallationTokenProviderOptions {
	installationId: number;
	exchangeToken: (installationId: number) => Promise<InstallationTokenResponse>;
	now?: () => number;
}

/**
 * Exchanges a GitHub App JWT for an installation access token and caches the
 * settled token string until 5 minutes before `expires_at`.
 */
export function createInstallationTokenProvider(
	options: InstallationTokenProviderOptions,
): () => Promise<string> {
	const now = options.now ?? Date.now;
	let cached: { token: string; expiresAtMs: number } | null = null;

	return async function getInstallationToken(): Promise<string> {
		const nowMs = now();
		if (cached && nowMs < cached.expiresAtMs - INSTALLATION_TOKEN_REFRESH_BUFFER_MS) {
			return cached.token;
		}

		const data = await options.exchangeToken(options.installationId);
		if (typeof data.token !== "string" || data.token === "") {
			throw new Error("GitHub did not return an installation token.");
		}
		const parsedExpiry =
			typeof data.expires_at === "string" ? Date.parse(data.expires_at) : Number.NaN;
		const expiresAtMs = Number.isFinite(parsedExpiry)
			? parsedExpiry
			: nowMs + DEFAULT_INSTALLATION_TOKEN_TTL_MS;

		cached = { token: data.token, expiresAtMs };
		return data.token;
	};
}
