/** The repository a webhook payload names, as the canonical key it is routed by. */
import { isRepositoryName, repoKey } from "../repositories.ts";

export function extractRepository(payload: unknown): string | null {
	if (typeof payload !== "object" || payload === null) return null;
	const repository = (payload as { repository?: unknown }).repository;
	if (typeof repository !== "object" || repository === null) return null;
	const fullName = (repository as { full_name?: unknown }).full_name;
	return isRepositoryName(fullName) ? repoKey(fullName) : null;
}
