import type { PigApp } from "../durable/runtime-types.ts";
import { parseAllowedActors, parseServedRepos } from "../env-config.ts";
import { MAX_JSON_BODY_BYTES } from "../http-api.ts";
import { readVerifiedWebhook, type VerifiedWebhook } from "../http-router.ts";
import { isAdmissionPlan } from "../jobs/admission.ts";
import { asRecord } from "../json.ts";
import { repoKey } from "../repositories.ts";
import { planWebhook } from "../webhooks/plan.ts";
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

export function webhookPlanConfig(
	env: Pick<WebhookEnv, "PIG_APP_SLUG" | "PIG_ALLOWED_ACTORS" | "PIG_REPOS">,
): WebhookPlanConfig {
	return {
		appSlug: env.PIG_APP_SLUG?.trim() || "pig",
		allowedActors: parseAllowedActors(env.PIG_ALLOWED_ACTORS),
		servedRepos: parseServedRepos(env.PIG_REPOS),
	};
}

/**
 * Evaluates `planWebhook` at the Cloudflare edge so ignored deliveries return
 * `202` without waking a repository Durable Object.
 */
export async function admitCloudflareWebhook<Id>(
	webhook: VerifiedWebhook,
	env: WebhookEnv<Id>,
): Promise<Response> {
	const { appSlug, allowedActors, servedRepos } = webhookPlanConfig(env);
	const plan = planWebhook(
		webhook.event,
		webhook.payload,
		appSlug,
		Date.now(),
		allowedActors,
		servedRepos,
	);
	if (plan.kind === "ignore") {
		return json({ ok: true, jobId: null, ignored: plan.reason }, 202);
	}
	const stub = env.REPOS.get(env.REPOS.idFromName(repoKey(plan.admission.repo)));
	return stub.fetch("https://pig-do/admit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			event: webhook.event,
			deliveryId: webhook.deliveryId,
			admission: plan.admission,
		}),
	});
}

export async function handleWebhook<Id>(
	request: Request,
	env: WebhookEnv<Id>,
): Promise<Response>;
export async function handleWebhook<Id>(
	webhook: VerifiedWebhook,
	env: WebhookEnv<Id>,
): Promise<Response>;
export async function handleWebhook<Id>(
	input: Request | VerifiedWebhook,
	env: WebhookEnv<Id>,
): Promise<Response> {
	if (input instanceof Request) {
		const verified = await readVerifiedWebhook(input, env.PIG_WEBHOOK_SECRET, {
			maxBytes: MAX_JSON_BODY_BYTES,
		});
		if (!verified.ok) return verified.response;
		return admitCloudflareWebhook(verified.webhook, env);
	}
	return admitCloudflareWebhook(input, env);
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
