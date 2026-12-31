import { readBoundedRequestBody } from "../bounded-body.ts";
import type { PigApp } from "../durable/runtime-types.ts";
import { parseAllowedActors, parseServedRepos } from "../env-config.ts";
import { asRecord } from "../json.ts";
import { isRepositoryName, repoKey } from "../repositories.ts";
import { planWebhook, type AdmissionPlan } from "../webhooks/plan.ts";
import {
	hasValidWebhookSignatureHeader,
	verifyWebhookSignatureWebCrypto,
} from "../webhooks/verify-webcrypto.ts";
import { json, type RepoNamespace } from "./http.ts";

export interface WebhookEnv<Id = unknown> {
	PIG_WEBHOOK_SECRET?: string | undefined;
	PIG_APP_SLUG?: string | undefined;
	PIG_ALLOWED_ACTORS?: string | undefined;
	PIG_REPOS?: string | undefined;
	REPOS: RepoNamespace<Id>;
}

export interface WebhookPlanConfig {
	appSlug: string;
	allowedActors: string[];
	servedRepos: string[];
}

const MAX_WEBHOOK_BODY_BYTES = 10 * 1024 * 1024;
const JOB_KINDS = new Set(["review", "work", "control", "intent"]);
const JOB_ORIGINS = new Set(["github", "console"]);
const SOURCE_TYPES = new Set(["issue", "pull_request", "generated", "repository"]);

export function webhookPlanConfig(
	env: Pick<WebhookEnv, "PIG_APP_SLUG" | "PIG_ALLOWED_ACTORS" | "PIG_REPOS">,
): WebhookPlanConfig {
	return {
		appSlug: env.PIG_APP_SLUG?.trim() || "pig",
		allowedActors: parseAllowedActors(env.PIG_ALLOWED_ACTORS),
		servedRepos: parseServedRepos(env.PIG_REPOS),
	};
}

export function isAdmissionPlan(value: unknown): value is AdmissionPlan {
	const plan = asRecord(value);
	if (!plan) return false;
	if (typeof plan.installationId !== "number" || !Number.isInteger(plan.installationId)) {
		return false;
	}
	if (!isRepositoryName(plan.repo)) return false;
	if (typeof plan.jobKind !== "string" || !JOB_KINDS.has(plan.jobKind)) return false;
	if (typeof plan.idempotencyKey !== "string" || plan.idempotencyKey.length === 0) {
		return false;
	}
	if (
		typeof plan.maxAttempts !== "number" ||
		!Number.isInteger(plan.maxAttempts) ||
		plan.maxAttempts <= 0
	) {
		return false;
	}
	if (typeof plan.chained !== "boolean") return false;
	const request = asRecord(plan.request);
	if (!request) return false;
	if (request.kind !== plan.jobKind) return false;
	if (typeof request.origin !== "string" || !JOB_ORIGINS.has(request.origin)) return false;
	if (typeof request.actor !== "string" || request.actor.length === 0) return false;
	if (typeof request.receivedAt !== "number" || !Number.isFinite(request.receivedAt)) {
		return false;
	}
	const source = asRecord(request.source);
	if (!source || typeof source.type !== "string" || !SOURCE_TYPES.has(source.type)) {
		return false;
	}
	if (!asRecord(request.trigger)) return false;
	return true;
}

export async function handleWebhook<Id>(
	request: Request,
	env: WebhookEnv<Id>,
): Promise<Response> {
	const signature = request.headers.get("x-hub-signature-256");
	if (!env.PIG_WEBHOOK_SECRET || !hasValidWebhookSignatureHeader(signature)) {
		return json({ error: "invalid signature" }, 401);
	}
	const bodyResult = await readBoundedRequestBody(request, MAX_WEBHOOK_BODY_BYTES);
	if (!bodyResult.ok) {
		return json({ error: "payload too large" }, 413);
	}
	const body = bodyResult.buffer;
	if (!(await verifyWebhookSignatureWebCrypto(env.PIG_WEBHOOK_SECRET, body, signature))) {
		return json({ error: "invalid signature" }, 401);
	}
	const event = request.headers.get("x-github-event");
	const deliveryId = request.headers.get("x-github-delivery");
	if (!event || !deliveryId) {
		return json({ error: "missing GitHub webhook headers" }, 400);
	}
	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(body));
	} catch {
		return json({ error: "invalid JSON payload" }, 400);
	}
	const { appSlug, allowedActors, servedRepos } = webhookPlanConfig(env);
	const plan = planWebhook(event, payload, appSlug, Date.now(), allowedActors, servedRepos);
	if (plan.kind === "ignore") {
		return json({ ok: true, jobId: null, ignored: plan.reason }, 202);
	}
	const stub = env.REPOS.get(env.REPOS.idFromName(repoKey(plan.admission.repo)));
	return stub.fetch("https://pig-do/admit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ event, deliveryId, admission: plan.admission }),
	});
}

/**
 * Handles `POST /admit` inside `RepoDurableObject`.
 *
 * Accepts the pre-computed `{ event, deliveryId, admission }` body forwarded by
 * the edge Worker without re-running `planWebhook`, while temporarily keeping
 * `{ event, deliveryId, payload }` compatibility for rolling deployments.
 */
export async function handleRepoAdmit(
	request: Request,
	runtime: Pick<PigApp, "admit" | "admitPlanned">,
): Promise<Response> {
	let parsed: unknown;
	try {
		parsed = await request.json();
	} catch {
		return json({ error: "invalid JSON body" }, 400);
	}
	const body = asRecord(parsed);
	if (!body) {
		return json({ error: "request body must be a JSON object" }, 400);
	}
	const event = typeof body.event === "string" && body.event.length > 0 ? body.event : null;
	const deliveryId =
		typeof body.deliveryId === "string" && body.deliveryId.length > 0 ? body.deliveryId : null;
	if (!event || !deliveryId) {
		return json({ error: "event and deliveryId are required" }, 400);
	}
	if ("admission" in body) {
		if (!isAdmissionPlan(body.admission)) {
			return json({ error: "invalid admission plan" }, 400);
		}
		const result = await runtime.admitPlanned({
			event,
			deliveryId,
			admission: body.admission,
		});
		return json(result.body, result.status);
	}
	if ("payload" in body) {
		const result = await runtime.admit({
			event,
			deliveryId,
			payload: body.payload,
		});
		return json(result.body, result.status);
	}
	return json({ error: "admission is required" }, 400);
}
