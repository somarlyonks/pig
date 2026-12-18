import { createHash } from "node:crypto";

/** A repository is addressed as `owner/name`. */
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * The one canonical spelling of a repository.
 *
 * GitHub treats owner and repository names case-insensitively, while PiG keys
 * durable storage, Durable Object routing, repository chains, idempotency keys,
 * and runner briefs by the string itself. Admitting one repository under two
 * spellings would split it into two independent halves: a webhook payload's
 * `full_name` is canonical, but a console claim or a runner's configured repo
 * list may not be. Every path folds the name through here before using it as a
 * key, so one repository has exactly one key no matter who names it.
 *
 * Only keys are folded. Anything user-facing (issue and comment bodies, review
 * text, push URLs, checkout names) takes its spelling from the GitHub API.
 */
export function repoKey(raw: string): string {
	return raw.trim().toLowerCase();
}

/**
 * A fixed-length, filesystem- and key-safe digest of the canonical repository key.
 *
 * Both the runner's brief ids and its bare-mirror directory names are derived from
 * a repository; deriving them from one helper keeps a repository's cached state
 * and its mirror in the same key space, whatever spelling a caller used.
 *
 * It is a digest and not an encoding on purpose: a repository name can reach 140
 * characters (`owner` 39 plus `name` 100), which encoded as hex would exceed the
 * 255-byte filename limit once a brief id or a `.git` suffix is appended, and would
 * put the full name on disk, in brief ids, and in Durable Object keys.
 *
 * It is SHA-256 truncated to 128 bits, not a cheaper non-cryptographic hash: its
 * consumers assume it is injective (a brief id is the only key for a dispatch, a
 * cancellation, and a cached result; a mirror directory is shared by both host
 * checkouts), so a collision would leak one repository's checkout into another's.
 * It stays synchronous, which brief ids need, and `node:crypto` is available on
 * both hosts through `nodejs_compat`.
 */
export function repoDigest(repo: string): string {
	return createHash("sha256").update(repoKey(repo)).digest("hex").slice(0, 32);
}

/** Whether a served-repository list names this repository, whatever the spellings. */
export function servesRepo(servedRepos: readonly string[], repo: string): boolean {
	const key = repoKey(repo);
	return servedRepos.some((served) => repoKey(served) === key);
}

/**
 * Whether a string names a repository. `.` and `..` satisfy the character classes
 * but name no repository, and would otherwise reach an allowlist, a dispatch key,
 * or a Durable Object id as a path-shaped name.
 */
export function isRepositoryName(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const key = repoKey(value);
	if (!REPOSITORY_PATTERN.test(key)) return false;
	return key.split("/").every((segment) => segment !== "." && segment !== "..");
}

/**
 * Parses a comma-separated repository list into canonical keys, with no repeats.
 *
 * A list that does not parse is an error rather than an empty list, because the
 * empty list means "every repository" for the allowlists that use it: a typo must
 * not widen what an instance serves.
 */
export function parseRepoList(raw: string | undefined, variable: string): string[] {
	const keys: string[] = [];
	for (const entry of (raw ?? "")
		.split(",")
		.map((value) => value.trim())
		.filter((value) => value !== "")) {
		if (!isRepositoryName(entry)) {
			throw new Error(`${variable} entry "${entry}" must be owner/repo`);
		}
		const key = repoKey(entry);
		if (!keys.includes(key)) keys.push(key);
	}
	return keys;
}
