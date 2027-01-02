import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { repoKey } from "../repositories.ts";
import {
	createAppJwtSigner,
	createInstallationTokenProvider,
	type InstallationTokenResponse,
} from "./auth.ts";
import {
	createGitHubClient,
	GitHubRequestError,
	type GitHubClient,
	type GitHubRequestErrorInfo,
	type GitHubResponse,
} from "./client.ts";

export { GitHubRequestError, type GitHubClient, type GitHubResponse };

export const DEFAULT_MAX_INSTALLATION_CLIENTS = 256;
export const DEFAULT_MAX_INSTALLATION_IDS = DEFAULT_MAX_INSTALLATION_CLIENTS;
export const DEFAULT_INSTALLATION_ID_TTL_MS = 5 * 60 * 1000;

export interface InstallationIdCacheOptions {
	ttlMs?: number | undefined;
	maxEntries?: number | undefined;
	now?: (() => number) | undefined;
}

/**
 * Bounded LRU + TTL cache mapping canonical `owner/repo` keys to settled
 * positive numeric GitHub App installation IDs.
 *
 * Only settled numeric IDs are stored (never unsettled `Promise` objects and
 * never negative `null`/404 results) so Cloudflare `workerd` `IoContext`
 * isolation is never violated across requests and newly installed apps work
 * immediately on the next dispatch.
 */
export class InstallationIdCache {
	private readonly entries = new Map<string, { installationId: number; expiresAt: number }>();
	private readonly ttlMs: number;
	private readonly maxEntries: number;
	private readonly now: () => number;

	constructor(options: InstallationIdCacheOptions = {}) {
		this.ttlMs = options.ttlMs ?? DEFAULT_INSTALLATION_ID_TTL_MS;
		this.maxEntries = options.maxEntries ?? DEFAULT_MAX_INSTALLATION_IDS;
		this.now = options.now ?? Date.now;
	}

	get size(): number {
		return this.entries.size;
	}

	get(repo: string, now = this.now()): number | null {
		const key = repoKey(repo);
		const entry = this.entries.get(key);
		if (!entry) return null;
		if (entry.expiresAt <= now) {
			this.entries.delete(key);
			return null;
		}
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.installationId;
	}

	set(repo: string, installationId: number, now = this.now()): void {
		if (!Number.isInteger(installationId) || installationId <= 0) return;
		if (this.ttlMs <= 0 || this.maxEntries <= 0) return;
		const key = repoKey(repo);
		if (key === "") return;
		this.entries.delete(key);
		this.entries.set(key, { installationId, expiresAt: now + this.ttlMs });
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	delete(repo: string): void {
		this.entries.delete(repoKey(repo));
	}

	deleteByInstallationId(installationId: number): void {
		for (const [key, entry] of this.entries.entries()) {
			if (entry.installationId === installationId) {
				this.entries.delete(key);
			}
		}
	}

	prune(activeInstallationIds: ReadonlySet<number>): void {
		for (const [key, entry] of this.entries.entries()) {
			if (!activeInstallationIds.has(entry.installationId)) {
				this.entries.delete(key);
			}
		}
	}
}

export async function fetchRepositoryInstallationId(
	app: GitHubClient,
	repo: string,
): Promise<number | null> {
	const slash = repo.indexOf("/");
	if (slash <= 0 || slash === repo.length - 1) return null;
	try {
		const response = await app.request("GET /repos/{owner}/{repo}/installation", {
			owner: repo.slice(0, slash),
			repo: repo.slice(slash + 1),
		});
		const data = response.data as { id?: unknown };
		return typeof data.id === "number" && Number.isInteger(data.id) && data.id > 0
			? data.id
			: null;
	} catch (error) {
		if ((error as { status?: number }).status === 404) return null;
		throw error;
	}
}

const REPO_OR_INSTALLATION_PATH_RE = /^\/?repos\/[^/]+\/[^/]+(?:\/installation)?\/?$/;

function basePathPrefix(baseUrl: string | undefined): string {
	if (!baseUrl) return "";
	try {
		return new URL(baseUrl).pathname.replace(/\/+$/, "");
	} catch {
		return "";
	}
}

function stripBasePath(path: string, basePath: string): string {
	if (basePath && path.startsWith(`${basePath}/`)) {
		return path.slice(basePath.length);
	}
	return path;
}

function isRepoOrInstallationPath(path: string, basePath: string): boolean {
	return REPO_OR_INSTALLATION_PATH_RE.test(stripBasePath(path, basePath));
}

function repoFromErrorInfo(info: GitHubRequestErrorInfo, basePath: string): string | null {
	const owner = info.params?.owner;
	const repo = info.params?.repo;
	if (typeof owner === "string" && owner !== "" && typeof repo === "string" && repo !== "") {
		return repoKey(`${owner}/${repo}`);
	}
	const normalizedPath = stripBasePath(info.path, basePath);
	const match = /^\/?repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(normalizedPath);
	if (!match) return null;
	try {
		return repoKey(`${decodeURIComponent(match[1]!)}/${decodeURIComponent(match[2]!)}`);
	} catch {
		return null;
	}
}

export interface GitHubClients {
	app: GitHubClient;
	installation(installationId: number): GitHubClient;
	installationToken?(installationId: number): Promise<string>;
	pruneInstallations?(activeInstallationIds: ReadonlySet<number>): void;
	resolveInstallationId?(repo: string): Promise<number | null>;
	rememberInstallationId?(repo: string, installationId: number): void;
	invalidateInstallationId?(repo: string): void;
}

export interface CreateGitHubClientsOptions {
	baseUrl?: string | undefined;
	fetch?: typeof globalThis.fetch | undefined;
	now?: (() => number) | undefined;
	installationIdTtlMs?: number | undefined;
	maxCachedInstallationIds?: number | undefined;
}

export function createGitHubClients(
	config: Pick<AppConfig, "appId" | "privateKey">,
	logger?: Logger,
	options?: CreateGitHubClientsOptions,
): GitHubClients {
	const getAppJwt = createAppJwtSigner({
		appId: config.appId,
		privateKey: config.privateKey,
		...(options?.now ? { now: options.now } : {}),
	});

	const installationIdCache = new InstallationIdCache({
		ttlMs: options?.installationIdTtlMs,
		maxEntries: options?.maxCachedInstallationIds,
		now: options?.now,
	});

	const basePath = basePathPrefix(options?.baseUrl);

	const app = createGitHubClient({
		getToken: getAppJwt,
		logger,
		baseUrl: options?.baseUrl,
		fetch: options?.fetch,
		onError: (info) => {
			if (info.status !== 401 && info.status !== 404) return;
			const repo = repoFromErrorInfo(info, basePath);
			if (repo) {
				installationIdCache.delete(repo);
			}
		},
	});

	const installationCache = new Map<
		number,
		{ client: GitHubClient; getToken: () => Promise<string> }
	>();

	function evictInstallation(installationId: number): void {
		installationCache.delete(installationId);
		installationIdCache.deleteByInstallationId(installationId);
	}

	function getOrCreateInstallation(installationId: number) {
		const cached = installationCache.get(installationId);
		if (cached) {
			installationCache.delete(installationId);
			installationCache.set(installationId, cached);
			return cached;
		}
		const getToken = createInstallationTokenProvider({
			installationId,
			exchangeToken: async (id) => {
				try {
					const response = await app.request<InstallationTokenResponse>(
						"POST /app/installations/{installation_id}/access_tokens",
						{ installation_id: id },
					);
					return response.data;
				} catch (error) {
					const status = (error as { status?: unknown })?.status;
					if (status === 401 || status === 404) {
						evictInstallation(id);
					}
					throw error;
				}
			},
			...(options?.now ? { now: options.now } : {}),
		});
		const entry = {
			client: createGitHubClient({
				getToken,
				logger,
				baseUrl: options?.baseUrl,
				fetch: options?.fetch,
				onError: (info) => {
					if (info.status === 401) {
						evictInstallation(installationId);
						const repo = repoFromErrorInfo(info, basePath);
						if (repo) installationIdCache.delete(repo);
						return;
					}
					if (info.status === 404 && isRepoOrInstallationPath(info.path, basePath)) {
						const repo = repoFromErrorInfo(info, basePath);
						if (repo) installationIdCache.delete(repo);
					}
				},
			}),
			getToken,
		};
		installationCache.set(installationId, entry);
		if (installationCache.size > DEFAULT_MAX_INSTALLATION_CLIENTS) {
			const oldest = installationCache.keys().next().value;
			if (oldest !== undefined) {
				installationCache.delete(oldest);
			}
		}
		return entry;
	}

	return {
		app,
		installation(installationId: number): GitHubClient {
			return getOrCreateInstallation(installationId).client;
		},
		installationToken(installationId: number): Promise<string> {
			return getOrCreateInstallation(installationId).getToken();
		},
		pruneInstallations(activeInstallationIds: ReadonlySet<number>): void {
			for (const installationId of installationCache.keys()) {
				if (!activeInstallationIds.has(installationId)) {
					installationCache.delete(installationId);
				}
			}
			installationIdCache.prune(activeInstallationIds);
		},
		async resolveInstallationId(repo: string): Promise<number | null> {
			const key = repoKey(repo);
			const cached = installationIdCache.get(key);
			if (cached !== null) {
				return cached;
			}
			const resolved = await fetchRepositoryInstallationId(app, key);
			if (resolved !== null) {
				installationIdCache.set(key, resolved);
			}
			return resolved;
		},
		rememberInstallationId(repo: string, installationId: number): void {
			installationIdCache.set(repo, installationId);
		},
		invalidateInstallationId(repo: string): void {
			installationIdCache.delete(repo);
		},
	};
}

export interface ClassifiedGitHubError {
	status: number | null;
	retryable: boolean;
	message: string;
}

export function classifyGitHubError(error: unknown): ClassifiedGitHubError {
	if (typeof error !== "object" || error === null) {
		return { status: null, retryable: true, message: String(error) };
	}

	const candidate = error as {
		status?: unknown;
		message?: unknown;
		response?: { headers?: Record<string, string | undefined> };
	};
	const status = typeof candidate.status === "number" ? candidate.status : null;
	const message = typeof candidate.message === "string" ? candidate.message : String(error);
	const remaining = candidate.response?.headers?.["x-ratelimit-remaining"];
	const retryAfter = candidate.response?.headers?.["retry-after"];

	const retryable =
		status === null ||
		status >= 500 ||
		status === 429 ||
		(status === 403 && (remaining === "0" || retryAfter !== undefined));
	return { status, retryable, message };
}
