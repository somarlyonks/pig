import type { GitHubClient } from "../github/app.ts";
import type { RepositoryInfo } from "../github/repo.ts";
import type { Logger } from "../logger.ts";
import type { RepoConfig } from "../repo-config.ts";
import { PermanentJobError } from "../jobs/errors.ts";

export type CollaboratorPermissionLookup = Promise<
	{ ok: true; permission: string | null } | { ok: false; error: unknown }
>;

export function lookupCollaboratorPermission(
	octokit: GitHubClient,
	repo: { owner: string; name: string },
	actor: string,
): CollaboratorPermissionLookup {
	return octokit.repos
		.getCollaboratorPermissionLevel({
			owner: repo.owner,
			repo: repo.name,
			username: actor,
		})
		.then(
			({ data }) => ({ ok: true as const, permission: data.permission }),
			(error: unknown) => {
				if ((error as { status?: number }).status === 404) {
					return { ok: true as const, permission: null };
				}
				return { ok: false as const, error };
			},
		);
}

export async function assertAuthorized(
	octokit: GitHubClient,
	repoInfo: RepositoryInfo,
	actor: string,
	config: RepoConfig,
	logger: Logger,
	permissionLookup?: CollaboratorPermissionLookup,
): Promise<void> {
	if (config.permissions.allow.includes(actor.toLowerCase())) {
		return;
	}
	const result = await (permissionLookup ??
		lookupCollaboratorPermission(octokit, repoInfo, actor));
	if (!result.ok) {
		throw result.error;
	}
	const allowed =
		result.permission !== null &&
		["admin", "maintain", "write", "push"].includes(result.permission.toLowerCase());
	if (!allowed) {
		logger.info("Authorization denied", { actor });
		throw new PermanentJobError(
			`@${actor} needs write access to this repository to use PiG.`,
		);
	}
}
