import { parseContentLength, readBoundedRequestBody } from "../bounded-body.ts";
import { parseModelGateway } from "../durable/model-gateway.ts";
import { RUNNER_MODEL_PROXY_PREFIX } from "../durable/runner-brief.ts";
import { requireRunnerBearer } from "../http-api.ts";
import {
	getCloudflareProvider,
	type CloudflareProviderEnvKey,
} from "./providers.ts";

const MAX_MODEL_PROXY_BODY_BYTES = 20 * 1024 * 1024;

type FixedLengthStreamConstructor = new (
	expectedLength: number,
) => TransformStream<Uint8Array, Uint8Array>;

function getFixedLengthStreamConstructor(): FixedLengthStreamConstructor | undefined {
	const candidate = (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;
	return typeof candidate === "function"
		? (candidate as FixedLengthStreamConstructor)
		: undefined;
}

/**
 * Enforces an exact byte count on a streaming request body. Uses Cloudflare's
 * native `FixedLengthStream` when available so Workers emit `Content-Length`
 * without chunked transfer encoding; falls back to a Web `TransformStream` on
 * Node.js runtimes.
 */
function createExactLengthStream(
	source: ReadableStream<Uint8Array>,
	expectedLength: number,
): ReadableStream<Uint8Array> {
	const FixedLengthStreamCtor = getFixedLengthStreamConstructor();
	if (FixedLengthStreamCtor) {
		return source.pipeThrough(new FixedLengthStreamCtor(expectedLength));
	}
	let transferred = 0;
	const limiter = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			if (chunk.byteLength === 0) return;
			transferred += chunk.byteLength;
			if (transferred > expectedLength) {
				controller.error(
					new TypeError(
						`Request body exceeded declared Content-Length (${expectedLength} bytes)`,
					),
				);
				return;
			}
			controller.enqueue(chunk);
		},
		flush(controller) {
			if (transferred !== expectedLength) {
				controller.error(
					new TypeError(
						`Request body truncated before declared Content-Length (${transferred} of ${expectedLength} bytes)`,
					),
				);
			}
		},
	});
	return source.pipeThrough(limiter);
}

export interface ModelProxyEnv extends Partial<Record<CloudflareProviderEnvKey, string | undefined>> {
	PIG_RUNNER_TOKEN?: string | undefined;
	PIG_MODEL_GATEWAY?: string | undefined;
}

interface UpstreamTarget {
	baseUrl: string;
	authHeaderName: string;
	authHeaderValue: string;
}

const HOP_BY_HOP_HEADERS = new Set([
	"accept-encoding",
	"authorization",
	"x-api-key",
	"x-goog-api-key",
	"host",
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"content-length",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
	"transfer-encoding",
	"connection",
	"content-length",
	"content-encoding",
]);

/**
 * Different pi-ai API clients transmit the provider key in different headers
 * (`Authorization: Bearer`, `x-api-key`, or `x-goog-api-key`). Accept the
 * runner token from whichever header the client library used so the runner can
 * point any pi-ai provider at the Worker proxy without custom wire glue.
 */
function extractRunnerToken(request: Request): string | null {
	const authorization = request.headers.get("authorization");
	if (authorization) {
		const match = /^bearer\s+(.+)$/i.exec(authorization.trim());
		if (match?.[1]) return match[1].trim();
	}
	const xApiKey = request.headers.get("x-api-key")?.trim();
	if (xApiKey) return xApiKey;
	const googleKey = request.headers.get("x-goog-api-key")?.trim();
	if (googleKey) return googleKey;
	return null;
}

function resolveUpstreamTarget(provider: string, env: ModelProxyEnv): UpstreamTarget | null {
	if (provider === "gateway") {
		try {
			const gateway = parseModelGateway(env.PIG_MODEL_GATEWAY);
			if (!gateway) return null;
			return {
				baseUrl: gateway.baseUrl.replace(/\/+$/, ""),
				authHeaderName: "authorization",
				authHeaderValue: `Bearer ${gateway.apiKey}`,
			};
		} catch {
			return null;
		}
	}
	const target = getCloudflareProvider(provider);
	if (!target) return null;
	const apiKey = env[target.envKey]?.trim();
	if (!apiKey) return null;
	return {
		baseUrl: target.baseUrl,
		authHeaderName: target.authHeaderName,
		authHeaderValue: target.bearer ? `Bearer ${apiKey}` : apiKey,
	};
}

function isSafeSubpath(subpath: string): boolean {
	if (!subpath) return false;
	let decoded: string;
	try {
		decoded = decodeURIComponent(subpath);
	} catch {
		return false;
	}
	if (!decoded || decoded.includes("\\") || decoded.includes("\0")) return false;
	const normalized = decoded.endsWith("/") && decoded.length > 1 ? decoded.slice(0, -1) : decoded;
	const segments = normalized.split("/");
	return !segments.some((segment) => segment === ".." || segment === "." || segment === "");
}

function buildForwardHeaders(request: Request, target: UpstreamTarget): Headers {
	const headers = new Headers();
	request.headers.forEach((value, key) => {
		const lower = key.toLowerCase();
		if (HOP_BY_HOP_HEADERS.has(lower) || lower.startsWith("cf-")) return;
		headers.set(key, value);
	});
	headers.set(target.authHeaderName, target.authHeaderValue);
	return headers;
}

function resolveProxyRequest(
	url: URL,
	env: ModelProxyEnv,
): { target: UpstreamTarget; upstreamUrl: string } | Response {
	if (!url.pathname.startsWith(RUNNER_MODEL_PROXY_PREFIX)) {
		return Response.json({ error: "not found" }, { status: 404 });
	}
	const rest = url.pathname.slice(RUNNER_MODEL_PROXY_PREFIX.length);
	const slash = rest.indexOf("/");
	if (slash <= 0 || slash === rest.length - 1) {
		return Response.json({ error: "model proxy provider and subpath are required" }, { status: 400 });
	}
	const provider = rest.slice(0, slash).trim().toLowerCase();
	const subpath = rest.slice(slash + 1);
	if (!isSafeSubpath(subpath)) {
		return Response.json({ error: "invalid model proxy path" }, { status: 400 });
	}
	const target = resolveUpstreamTarget(provider, env);
	if (!target) {
		return Response.json(
			{ error: `model proxy provider "${provider}" is not configured` },
			{ status: 404 },
		);
	}
	// Avoid duplicating a version prefix like `/v1/v1/...` when a provider base URL
	// already ends with `/v1` and a client appends `v1/...`.
	const normalizedSubpath =
		target.baseUrl.endsWith("/v1") && subpath.startsWith("v1/")
			? subpath.slice(3)
			: subpath;
	return {
		target,
		upstreamUrl: `${target.baseUrl}/${normalizedSubpath}${url.search}`,
	};
}

async function prepareUpstreamBody(
	request: Request,
	headers: Headers,
): Promise<{ init: RequestInit & { duplex?: "half" }; streamingBody: ReadableStream<Uint8Array> | undefined } | Response> {
	const declaredLength = parseContentLength(request.headers.get("content-length"));
	if (declaredLength !== null && declaredLength > MAX_MODEL_PROXY_BODY_BYTES) {
		await request.body?.cancel().catch(() => {});
		return Response.json({ error: "payload too large" }, { status: 413 });
	}

	const canHaveBody = request.method !== "GET" && request.method !== "HEAD";
	let body: RequestInit["body"] | undefined;
	let streamingBody: ReadableStream<Uint8Array> | undefined;

	if (canHaveBody && request.body !== null) {
		if (declaredLength === 0) {
			await request.body.cancel().catch(() => {});
			headers.set("content-length", "0");
		} else if (declaredLength !== null) {
			headers.set("content-length", String(declaredLength));
			streamingBody = createExactLengthStream(request.body, declaredLength);
			body = streamingBody;
		} else {
			const bodyResult = await readBoundedRequestBody(request, MAX_MODEL_PROXY_BODY_BYTES);
			if (!bodyResult.ok) {
				return Response.json({ error: "payload too large" }, { status: 413 });
			}
			body = bodyResult.buffer;
			headers.set("content-length", String(bodyResult.buffer.byteLength));
		}
	} else if (canHaveBody && declaredLength === 0) {
		headers.set("content-length", "0");
	}

	const init: RequestInit & { duplex?: "half" } = {
		method: request.method,
		headers,
		...(body !== undefined ? { body } : {}),
		...(streamingBody !== undefined ? { duplex: "half" } : {}),
	};
	return { init, streamingBody };
}

function buildProxyResponse(upstream: Response): Response {
	const responseHeaders = new Headers();
	upstream.headers.forEach((value, key) => {
		if (STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) return;
		responseHeaders.set(key, value);
	});
	responseHeaders.set("cache-control", "no-store");
	return new Response(upstream.body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers: responseHeaders,
	});
}

/**
 * Proxies authenticated model API requests from the trusted runner to the
 * Worker's configured model provider/gateway so provider API keys never leave
 * Cloudflare. Streams responses directly for SSE compatibility.
 */
export async function handleRunnerModelProxy(
	request: Request,
	env: ModelProxyEnv,
	url: URL,
	fetchImpl: typeof fetch = fetch,
): Promise<Response> {
	const denied = await requireRunnerBearer(request, env.PIG_RUNNER_TOKEN, extractRunnerToken);
	if (denied) return denied;

	const resolved = resolveProxyRequest(url, env);
	if (resolved instanceof Response) return resolved;

	const headers = buildForwardHeaders(request, resolved.target);
	const prepared = await prepareUpstreamBody(request, headers);
	if (prepared instanceof Response) return prepared;

	let upstream: Response;
	try {
		upstream = await fetchImpl(resolved.upstreamUrl, prepared.init);
	} catch (error) {
		await prepared.streamingBody?.cancel().catch(() => {});
		throw error;
	}
	return buildProxyResponse(upstream);
}
