/**
 * Zero-dependency Fetch-standard HTTP router and shared PiG API route table.
 * Portable across Node.js and Cloudflare Workers without Node-only imports.
 */

import { readBoundedRequestBody } from "./bounded-body.ts";
import { PIG_CAPABILITIES } from "./dispatch/capabilities.ts";
import { parseDispatchEnvelope } from "./dispatch/input.ts";
import { isValidDispatchKey, type DispatchPlanInput } from "./dispatch/plan.ts";
import {
	json,
	MAX_JSON_BODY_BYTES,
	parsePageLimit,
	readBoundedJsonBody,
	requireAdminBearer,
} from "./http-api.ts";
import {
	hasValidWebhookSignatureHeader,
	verifyWebhookSignatureWebCrypto,
} from "./webhooks/verify-webcrypto.ts";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

export interface RouteContext {
	request: Request;
	url: URL;
	params: Record<string, string>;
}

export type RouteHandler = (context: RouteContext) => Promise<Response> | Response;

export interface RouteDefinition {
	/** Exact path (e.g. "/api/jobs"), parameterized path (e.g. "/api/jobs/:id"), or prefix when `prefix: true`. */
	path: string;
	/** Allowed HTTP methods. When omitted, any method is passed through to the handler. */
	methods?: readonly HttpMethod[];
	/** When true, matches any pathname starting with `path`. */
	prefix?: boolean;
	handler: RouteHandler;
}

export interface VerifiedWebhook {
	event: string;
	deliveryId: string;
	payload: unknown;
}

export type VerifiedWebhookResult =
	| { ok: true; webhook: VerifiedWebhook }
	| { ok: false; response: Response };

export interface ReadVerifiedWebhookOptions {
	maxBytes?: number;
	onInvalidSignature?: ((deliveryId: string | null) => void) | undefined;
}

export interface SharedApiHost {
	readonly adminToken: string | undefined;
	readonly webhookSecret: string | undefined;
	readonly workerVersion: string;
	health(): Promise<Record<string, unknown>> | Record<string, unknown>;
	root(): Record<string, unknown>;
	dispatch(input: DispatchPlanInput): Promise<Response>;
	/** Optional host-level validation on the `repo` query param for all `/api/jobs*` routes. */
	validateJobsRepo?(repo: string | null): Response | null;
	getJobByDispatchKey(dispatchKey: string, repo: string | null): Promise<Response>;
	listJobs(repo: string, limit: number): Promise<Response>;
	getJob(id: string, repo: string | null): Promise<Response>;
	admitWebhook(webhook: VerifiedWebhook): Promise<Response>;
	onInvalidWebhookSignature?: ((deliveryId: string | null) => void) | undefined;
}

function matchPatternSegments(
	patternSegments: readonly string[],
	pathSegments: readonly string[],
): Record<string, string> | null {
	if (patternSegments.length !== pathSegments.length) return null;
	const params: Record<string, string> = {};
	for (let i = 0; i < patternSegments.length; i += 1) {
		const pattern = patternSegments[i];
		const actual = pathSegments[i];
		if (pattern === undefined || actual === undefined) return null;
		if (pattern.startsWith(":")) {
			if (actual === "") return null;
			params[pattern.slice(1)] = actual;
		} else if (pattern !== actual) {
			return null;
		}
	}
	return params;
}

function matchRoute(route: RouteDefinition, pathname: string): Record<string, string> | null {
	if (route.prefix) {
		return pathname.startsWith(route.path) ? {} : null;
	}
	if (!route.path.includes(":")) {
		return pathname === route.path ? {} : null;
	}
	return matchPatternSegments(route.path.split("/"), pathname.split("/"));
}

export function createFetchRouter(
	routes: readonly RouteDefinition[],
): (request: Request) => Promise<Response> {
	return async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		let pathMatched = false;
		for (const route of routes) {
			const params = matchRoute(route, url.pathname);
			if (!params) continue;
			pathMatched = true;
			if (!route.methods || route.methods.includes(request.method as HttpMethod)) {
				return route.handler({ request, url, params });
			}
		}
		if (pathMatched) {
			return json({ error: "method not allowed" }, 405);
		}
		return json({ error: "not found" }, 404);
	};
}

/**
 * Validates the GitHub webhook signature header before reading the bounded body,
 * verifies the HMAC-SHA256 digest via Web Crypto, and parses the JSON payload.
 */
export async function readVerifiedWebhook(
	request: Request,
	secret: string | undefined,
	options?: ReadVerifiedWebhookOptions,
): Promise<VerifiedWebhookResult> {
	const signature = request.headers.get("x-hub-signature-256");
	const deliveryId = request.headers.get("x-github-delivery");
	if (!secret || !hasValidWebhookSignatureHeader(signature)) {
		options?.onInvalidSignature?.(deliveryId);
		return { ok: false, response: json({ error: "invalid signature" }, 401) };
	}
	const bodyResult = await readBoundedRequestBody(
		request,
		options?.maxBytes ?? MAX_JSON_BODY_BYTES,
	);
	if (!bodyResult.ok) {
		return { ok: false, response: json({ error: "payload too large" }, 413) };
	}
	if (!(await verifyWebhookSignatureWebCrypto(secret, bodyResult.buffer, signature))) {
		options?.onInvalidSignature?.(deliveryId);
		return { ok: false, response: json({ error: "invalid signature" }, 401) };
	}
	const event = request.headers.get("x-github-event");
	if (!event || !deliveryId) {
		return { ok: false, response: json({ error: "missing GitHub webhook headers" }, 400) };
	}
	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(bodyResult.buffer));
	} catch {
		return { ok: false, response: json({ error: "invalid JSON payload" }, 400) };
	}
	return { ok: true, webhook: { event, deliveryId, payload } };
}

async function handleCapabilities(host: SharedApiHost, request: Request): Promise<Response> {
	const denied = await requireAdminBearer(request, host.adminToken);
	if (denied) return denied;
	return json({
		worker: { name: "PiG", version: host.workerVersion },
		capabilities: PIG_CAPABILITIES,
	});
}

async function handleDispatchRoute(host: SharedApiHost, request: Request): Promise<Response> {
	const denied = await requireAdminBearer(request, host.adminToken);
	if (denied) return denied;
	const body = await readBoundedJsonBody(request);
	if (!body.ok) return body.response;
	const parsed = parseDispatchEnvelope({ value: body.value, now: Date.now() });
	if (!parsed.ok) return json({ error: parsed.error }, 400);
	return host.dispatch(parsed.input);
}

async function handleJobsCollection(
	host: SharedApiHost,
	request: Request,
	url: URL,
): Promise<Response> {
	const denied = await requireAdminBearer(request, host.adminToken);
	if (denied) return denied;
	const repo = url.searchParams.get("repo");
	const repoError = host.validateJobsRepo?.(repo);
	if (repoError) return repoError;
	const dispatchKey = url.searchParams.get("dispatchKey");
	if (dispatchKey !== null) {
		if (!isValidDispatchKey(dispatchKey)) {
			return json({ error: "invalid dispatchKey" }, 400);
		}
		return host.getJobByDispatchKey(dispatchKey, repo);
	}
	if (!repo) {
		return json({ error: "repo query parameter is required" }, 400);
	}
	const limit = parsePageLimit(url.searchParams.get("limit"));
	return host.listJobs(repo, limit);
}

async function handleJobById(
	host: SharedApiHost,
	request: Request,
	url: URL,
	id: string,
): Promise<Response> {
	const denied = await requireAdminBearer(request, host.adminToken);
	if (denied) return denied;
	const repo = url.searchParams.get("repo");
	const repoError = host.validateJobsRepo?.(repo);
	if (repoError) return repoError;
	return host.getJob(id, repo);
}

async function handleWebhookRoute(host: SharedApiHost, request: Request): Promise<Response> {
	const verified = await readVerifiedWebhook(request, host.webhookSecret, {
		onInvalidSignature: host.onInvalidWebhookSignature,
	});
	if (!verified.ok) return verified.response;
	return host.admitWebhook(verified.webhook);
}

export function createSharedApiRoutes(host: SharedApiHost): RouteDefinition[] {
	return [
		{
			path: "/healthz",
			methods: ["GET"],
			handler: async () => json(await host.health()),
		},
		{
			path: "/",
			methods: ["GET"],
			handler: () => json(host.root()),
		},
		{
			path: "/api/capabilities",
			methods: ["GET"],
			handler: ({ request }) => handleCapabilities(host, request),
		},
		{
			path: "/api/dispatch",
			methods: ["POST"],
			handler: ({ request }) => handleDispatchRoute(host, request),
		},
		{
			path: "/api/jobs",
			methods: ["GET"],
			handler: ({ request, url }) => handleJobsCollection(host, request, url),
		},
		{
			path: "/api/jobs/:id",
			methods: ["GET"],
			handler: ({ request, url, params }) => handleJobById(host, request, url, params.id ?? ""),
		},
		{
			path: "/api/github/webhooks",
			methods: ["POST"],
			handler: ({ request }) => handleWebhookRoute(host, request),
		},
	];
}

export function createSharedApiRouter(
	host: SharedApiHost,
): (request: Request) => Promise<Response> {
	return createFetchRouter(createSharedApiRoutes(host));
}
