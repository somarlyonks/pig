import { servesRepo } from "../repositories.ts";

function isExplicitlyAllowed(allowedActors: readonly string[], login: string): boolean {
	const normalized = login.toLowerCase();
	return allowedActors.some((actor) => actor.toLowerCase() === normalized);
}

/** An empty allowlist means "anyone the repository authorizes". */
function actorAllowed(allowedActors: readonly string[], login: string): boolean {
	if (allowedActors.length === 0) return true;
	return isExplicitlyAllowed(allowedActors, login);
}

function isBot(login: string, type: string | null): boolean {
	return type === "Bot" || login.toLowerCase().endsWith("[bot]");
}

/** An empty list means "every repository this installation covers". */
export function repoServed(servedRepos: readonly string[], repo: string): boolean {
	if (servedRepos.length === 0) return true;
	return servesRepo(servedRepos, repo);
}

/**
 * Checks whether an actor is allowed to trigger a webhook admission, returning
 * the exact ignore reason or `null` when allowed.
 */
export function actorIgnoreReason(
	allowedActors: readonly string[],
	login: string,
	options: {
		userType?: string | null;
		allowExplicitBot?: boolean;
	} = {},
): string | null {
	if (isBot(login, options.userType ?? null)) {
		if (options.allowExplicitBot && isExplicitlyAllowed(allowedActors, login)) {
			return null;
		}
		return "bot author";
	}
	if (!actorAllowed(allowedActors, login)) {
		return "actor not allowed";
	}
	return null;
}

export function isOwnBot(login: string, appSlug: string): boolean {
	return login.toLowerCase() === `${appSlug.toLowerCase()}[bot]`;
}
