/**
 * Workers- and Node-safe HTTP authentication, bounded JSON parsing, pagination,
 * and JSON response helpers shared across hosts.
 */

import { type BoundedBodyRequest, readBoundedRequestBody } from "./bounded-body.ts";
import { constantTimeEquals } from "./webcrypto-auth.ts";

export const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024;

export interface HeaderReadableRequest {
	readonly headers: { get(name: string): string | null };
}

export interface HttpErrorPayload {
	status: number;
	body: { error: string };
}

export type BoundedJsonResult =
	| { ok: true; value: unknown }
	| { ok: false; response: Response };

export function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

export function extractBearerToken(authorization: string | null | undefined): string | null {
	if (!authorization?.startsWith("Bearer ")) return null;
	const token = authorization.slice("Bearer ".length).trim();
	return token === "" ? null : token;
}

async function checkConfiguredToken(
	provided: string | null | undefined,
	expectedToken: string | undefined,
	errors: {
		unconfigured: { status: number; error: string };
		unauthorized: { status: number; error: string };
	},
): Promise<HttpErrorPayload | null> {
	const expected = expectedToken?.trim();
	if (!expected) {
		return {
			status: errors.unconfigured.status,
			body: { error: errors.unconfigured.error },
		};
	}
	if (!provided || !(await constantTimeEquals(provided, expected))) {
		return {
			status: errors.unauthorized.status,
			body: { error: errors.unauthorized.error },
		};
	}
	return null;
}

const ADMIN_AUTH_ERRORS = {
	unconfigured: { status: 404, error: "not found" },
	unauthorized: { status: 401, error: "not found" },
} as const;

const RUNNER_AUTH_ERRORS = {
	unconfigured: { status: 404, error: "no runner is configured" },
	unauthorized: { status: 401, error: "unauthorized" },
} as const;

export function checkAdminBearer(
	authorization: string | null | undefined,
	token: string | undefined,
): Promise<HttpErrorPayload | null> {
	return checkConfiguredToken(extractBearerToken(authorization), token, ADMIN_AUTH_ERRORS);
}

export async function requireAdminBearer(
	request: HeaderReadableRequest,
	token: string | undefined,
): Promise<Response | null> {
	const denied = await checkAdminBearer(request.headers.get("authorization"), token);
	return denied ? json(denied.body, denied.status) : null;
}

export function checkRunnerToken(
	provided: string | null | undefined,
	token: string | undefined,
): Promise<HttpErrorPayload | null> {
	return checkConfiguredToken(provided, token, RUNNER_AUTH_ERRORS);
}

export function checkRunnerBearer(
	authorization: string | null | undefined,
	token: string | undefined,
): Promise<HttpErrorPayload | null> {
	return checkRunnerToken(extractBearerToken(authorization), token);
}

export async function requireRunnerBearer<R extends HeaderReadableRequest>(
	request: R,
	token: string | undefined,
	extractToken: (request: R) => string | null = (req) =>
		extractBearerToken(req.headers.get("authorization")),
): Promise<Response | null> {
	const denied = await checkRunnerToken(extractToken(request), token);
	return denied ? json(denied.body, denied.status) : null;
}

export async function readBoundedJsonBody(
	request: BoundedBodyRequest,
	maxBytes = MAX_JSON_BODY_BYTES,
): Promise<BoundedJsonResult> {
	const bodyResult = await readBoundedRequestBody(request, maxBytes);
	if (!bodyResult.ok) {
		return { ok: false, response: json({ error: "payload too large" }, 413) };
	}
	try {
		return { ok: true, value: JSON.parse(new TextDecoder().decode(bodyResult.buffer)) };
	} catch {
		return { ok: false, response: json({ error: "invalid JSON body" }, 400) };
	}
}

export function parsePageLimit(
	raw: string | null | undefined,
	defaultLimit = 20,
	maxLimit = 100,
): number {
	const parsed = Number(raw ?? defaultLimit);
	return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, maxLimit) : defaultLimit;
}
