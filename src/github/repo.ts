import type { GitHubClient } from "./app.ts";
import { repoKey } from "../repositories.ts";

export const DEFAULT_REPO_METADATA_TTL_MS = 5 * 60 * 1000;

export interface RepositoryInfo {
	owner: string;
	name: string;
	fullName: string;
	defaultBranch: string;
	archived: boolean;
}

export interface RepoMetadataLoaderOptions {
	ttlMs?: number;
	now?: () => number;
}

export function splitRepository(fullName: string): { owner: string; name: string } {
	const slash = fullName.indexOf("/");
	if (slash <= 0 || slash === fullName.length - 1) {
		throw new Error(`Invalid repository name: ${fullName}`);
	}
	return {
		owner: fullName.slice(0, slash),
		name: fullName.slice(slash + 1),
	};
}

export async function fetchRepository(octokit: GitHubClient, fullName: string): Promise<RepositoryInfo> {
	const { owner, name } = splitRepository(fullName);
	const { data } = await octokit.repos.get({ owner, repo: name });
	return {
		owner,
		name,
		fullName: data.full_name,
		defaultBranch: data.default_branch,
		archived: data.archived,
	};
}

export class RepoMetadataLoader {
	private readonly cache = new Map<string, { expiresAt: number; repo: RepositoryInfo }>();
	private readonly ttlMs: number;
	private readonly now: () => number;

	constructor(options: RepoMetadataLoaderOptions = {}) {
		this.ttlMs = options.ttlMs ?? DEFAULT_REPO_METADATA_TTL_MS;
		this.now = options.now ?? Date.now;
	}

	async get(octokit: GitHubClient, fullName: string, now = this.now()): Promise<RepositoryInfo> {
		const key = repoKey(fullName);
		const cached = this.cache.get(key);
		if (cached && cached.expiresAt > now) {
			return cached.repo;
		}

		// Cache only settled plain values (never an in-flight Promise) so reused
		// loaders on Cloudflare Workers never share an I/O promise across requests.
		const repo = await fetchRepository(octokit, fullName);
		this.cache.set(key, {
			expiresAt: now + this.ttlMs,
			repo,
		});
		return repo;
	}
}
