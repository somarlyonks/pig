import type { Logger } from "../logger.ts";
import { repoKey } from "../repositories.ts";
import type { GitHubClients } from "./app.ts";
import { createConcurrencyLimiter, normalizeConcurrency } from "./client.ts";
import { errorMessage } from "../error-text.ts";

/**
 * The repositories this instance serves.
 *
 * An explicit claim (`PIG_REPOS`) is the answer when it exists, so an operator
 * can narrow what PiG touches. Without one, the answer is every repository the
 * App's installations can reach: that is the same set admission already accepts,
 * and it is small enough to enumerate. It is never "everything" in the abstract —
 * a runner cannot serve a repository it cannot name, so the list has to be concrete.
 *
 * One broken installation must not decide the answer for the others. A suspended
 * installation cannot mint a token, and an installation uninstalled mid-listing
 * fails its call; either would make the whole enumeration throw, which reads to a
 * runner as "the Worker is down" rather than "one installation is gone". Those are
 * skipped and reported, and the answer says whether it is complete: a runner that
 * receives a partial list keeps serving what it already served, because a
 * repository dropped by one GitHub hiccup would churn its socket and delay work
 * that the Durable Object is still holding. Only an enumeration where every
 * installation failed is an error, so the runner retries rather than settling.
 */
export interface ServedRepos {
	repos: string[];
	/** False when an installation could not be listed, so the set may be short. */
	complete: boolean;
}

export const DEFAULT_INSTALLATION_CONCURRENCY = 5;

export async function resolveServedRepos(options: {
	clients: GitHubClients;
	logger?: Logger;
	concurrency?: number;
}): Promise<ServedRepos> {
	const maxConcurrency = normalizeConcurrency(
		options.concurrency,
		DEFAULT_INSTALLATION_CONCURRENCY,
	);
	const limiter = createConcurrencyLimiter(maxConcurrency);
	const installations = await options.clients.app.paginate(
		options.clients.app.rest.apps.listInstallations,
		{ per_page: 100 },
		{ limiter },
	);
	const keys = new Set<string>();
	let failures = 0;
	let firstFailure: unknown = null;
	const usable = installations.filter((installation) => {
		if (installation.suspended_at) {
			options.logger?.info("Skipping a suspended installation", {
				installationId: installation.id,
			});
			return false;
		}
		return true;
	});
	options.clients.pruneInstallations?.(new Set(usable.map((installation) => installation.id)));

	const workerCount = Math.min(usable.length, maxConcurrency);
	let nextIndex = 0;

	const worker = async (): Promise<void> => {
		while (nextIndex < usable.length) {
			const installation = usable[nextIndex];
			nextIndex += 1;
			if (!installation) continue;
			try {
				const client = options.clients.installation(installation.id);
				const repositories = await client.paginate(
					client.rest.apps.listReposAccessibleToInstallation,
					{ per_page: 100 },
					{ limiter },
				);
				for (const repository of repositories) {
					// Archived repositories stay in the set: admission accepts them too, and
					// a job there ends as a permanent "this repository is archived" error
					// rather than as work that no runner ever picks up.
					keys.add(repoKey(repository.full_name));
				}
			} catch (error) {
				failures += 1;
				firstFailure ??= error;
				options.logger?.warn("Could not list an installation's repositories", {
					installationId: installation.id,
					error: errorMessage(error),
				});
			}
		}
	};

	await Promise.all(Array.from({ length: workerCount }, () => worker()));

	if (usable.length > 0 && failures === usable.length) {
		throw firstFailure instanceof Error
			? firstFailure
			: new Error(`Could not list repositories for any installation: ${String(firstFailure)}`);
	}
	return { repos: [...keys].sort(), complete: failures === 0 };
}
