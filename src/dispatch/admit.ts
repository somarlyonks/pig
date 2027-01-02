import { fetchRepositoryInstallationId, type GitHubClient } from "../github/app.ts";
import {
	admitDispatch,
	type AdmissionDeps,
	type WebhookResult,
} from "../durable/admission.ts";
import { servesRepo } from "../repositories.ts";
import { dispatchRepository, type DispatchPlanInput } from "./plan.ts";

export async function resolveInstallationId(
	app: GitHubClient,
	repo: string,
): Promise<number | null> {
	return fetchRepositoryInstallationId(app, repo);
}

export async function dispatchCommand<S extends { phase: string }, R>(options: {
	deps: AdmissionDeps<S, R>;
	app: GitHubClient;
	input: DispatchPlanInput;
	resolveInstallationId?: (repo: string) => Promise<number | null>;
}): Promise<WebhookResult> {
	const allowed = options.deps.allowedActors ?? [];
	if (allowed.length > 0 && !allowed.includes(options.input.actor.toLowerCase())) {
		return { status: 403, body: { error: "actor not allowed" } };
	}
	const repo = dispatchRepository(options.input.params);
	if (!repo) {
		return { status: 400, body: { error: "params.repo must be owner/name" } };
	}
	const served = options.deps.servedRepos ?? [];
	if (served.length > 0 && !servesRepo(served, repo)) {
		return { status: 403, body: { error: "repo not served by this PiG" } };
	}
	const resolve =
		options.resolveInstallationId ??
		((targetRepo: string) => resolveInstallationId(options.app, targetRepo));
	return admitDispatch(options.deps, {
		...options.input,
		resolveInstallationId: resolve,
	});
}
