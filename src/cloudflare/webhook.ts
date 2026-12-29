import { readBoundedRequestBody } from "../bounded-body.ts";
import { parseAllowedActors, parseServedRepos } from "../config.ts";
import { repoKey } from "../repositories.ts";
import { planWebhook } from "../webhooks/plan.ts";
import {
	hasValidWebhookSignatureHeader,
	verifyWebhookSignatureWebCrypto,
} from "../webhooks/verify-webcrypto.ts";

export interface WebhookEnv<Id = unknown> {
	PIG_WEBHOOK_SECRET?: string | undefined;
	PIG_APP_SLUG?: string | undefined;
	PIG_ALLOWED_ACTORS?: string | undefined;
	PIG_REPOS?: string | undefined;
	REPOS: {
		idFromName(name: string): Id;
		get(id: Id): {
			fetch(
				input: string,
				init?: {
					method?: string;
					headers?: Record<string, string>;
					body?: RequestInit["body"];
				},
			): Promise<Response>;
		};
	};
}

export interface WebhookPlanConfig {
	appSlug: string;
	allowedActors: string[];
	servedRepos: string[];
}

const MAX_WEBHOOK_BODY_BYTES = 10 * 1024 * 1024;

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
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
		body: JSON.stringify({ event, deliveryId, payload }),
	});
}
