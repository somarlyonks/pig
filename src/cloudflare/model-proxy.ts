import { readBoundedRequestBody } from "../bounded-body.ts";
import { parseModelGateway } from "../durable/model-gateway.ts";
import { RUNNER_MODEL_PROXY_PREFIX } from "../durable/runner-brief.ts";

const MAX_MODEL_PROXY_BODY_BYTES = 20 * 1024 * 1024;

export interface ModelProxyEnv {
	PIG_RUNNER_TOKEN?: string | undefined;
	PIG_MODEL_GATEWAY?: string | undefined;
	OPENAI_API_KEY?: string | undefined;
	ANTHROPIC_API_KEY?: string | undefined;
	DEEPSEEK_API_KEY?: string | undefined;
	GEMINI_API_KEY?: string | undefined;
	OPENROUTER_API_KEY?: string | undefined;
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

async function constantTimeEquals(provided: string, expected: string): Promise<boolean> {
	const encoder = new TextEncoder();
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

interface StaticProviderTarget {
	envKey:
		| "OPENAI_API_KEY"
		| "ANTHROPIC_API_KEY"
		| "DEEPSEEK_API_KEY"
		| "GEMINI_API_KEY"
		| "OPENROUTER_API_KEY";
	baseUrl: string;
	authHeaderName: string;
	bearer?: boolean;
}

const PROVIDER_TARGETS: Record<string, StaticProviderTarget> = {
	openai: {
		envKey: "OPENAI_API_KEY",
		baseUrl: "https://api.openai.com/v1",
		authHeaderName: "authorization",
		bearer: true,
	},
	anthropic: {
		envKey: "ANTHROPIC_API_KEY",
		baseUrl: "https://api.anthropic.com",
		authHeaderName: "x-api-key",
	},
	deepseek: {
		envKey: "DEEPSEEK_API_KEY",
		baseUrl: "https://api.deepseek.com",
		authHeaderName: "authorization",
		bearer: true,
	},
	google: {
		envKey: "GEMINI_API_KEY",
		baseUrl: "https://generativelanguage.googleapis.com",
		authHeaderName: "x-goog-api-key",
	},
	openrouter: {
		envKey: "OPENROUTER_API_KEY",
		baseUrl: "https://openrouter.ai/api/v1",
		authHeaderName: "authorization",
		bearer: true,
	},
};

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
	if (!Object.hasOwn(PROVIDER_TARGETS, provider)) return null;
	const target = PROVIDER_TARGETS[provider]!;
	const apiKey = env[target.envKey]?.trim();
	if (!apiKey) return null;
	return {
		baseUrl: target.baseUrl,
		authHeaderName: target.authHeaderName,
		authHeaderValue: target.bearer ? `Bearer ${apiKey}` : apiKey,
	};
}

function isSafeSubpath(subpath: string): boolean {
	if (!subpath || subpath.includes("\\") || subpath.includes("\0")) return false;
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
	const expectedToken = env.PIG_RUNNER_TOKEN?.trim();
	if (!expectedToken) {
		return Response.json({ error: "no runner is configured" }, { status: 404 });
	}
	const provided = extractRunnerToken(request);
	if (!provided || !(await constantTimeEquals(provided, expectedToken))) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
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
	const upstreamUrl = `${target.baseUrl}/${normalizedSubpath}${url.search}`;
	const headers = buildForwardHeaders(request, target);
	const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
	let bodyBuffer: ArrayBuffer | undefined;
	if (hasBody) {
		const bodyResult = await readBoundedRequestBody(request, MAX_MODEL_PROXY_BODY_BYTES);
		if (!bodyResult.ok) {
			return Response.json({ error: "payload too large" }, { status: 413 });
		}
		bodyBuffer = bodyResult.buffer;
		headers.set("content-length", String(bodyBuffer.byteLength));
	}
	const init: RequestInit = {
		method: request.method,
		headers,
		...(bodyBuffer !== undefined ? { body: bodyBuffer } : {}),
	};

	const upstream = await fetchImpl(upstreamUrl, init);
	const responseHeaders = new Headers();
	upstream.headers.forEach((value, key) => {
		const lower = key.toLowerCase();
		if (
			lower === "transfer-encoding" ||
			lower === "connection" ||
			lower === "content-length" ||
			lower === "content-encoding"
		) {
			return;
		}
		responseHeaders.set(key, value);
	});
	responseHeaders.set("cache-control", "no-store");
	return new Response(upstream.body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers: responseHeaders,
	});
}
