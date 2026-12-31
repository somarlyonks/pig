import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import {
	createAppJwtSigner,
	createInstallationTokenProvider,
	type InstallationTokenResponse,
} from "./auth.ts";
import {
	createGitHubClient,
	GitHubRequestError,
	type GitHubClient,
	type GitHubResponse,
} from "./client.ts";

export { GitHubRequestError, type GitHubClient, type GitHubResponse };

export const DEFAULT_MAX_INSTALLATION_CLIENTS = 256;

export interface GitHubClients {
	app: GitHubClient;
	installation(installationId: number): GitHubClient;
	installationToken?(installationId: number): Promise<string>;
	pruneInstallations?(activeInstallationIds: ReadonlySet<number>): void;
}

export interface CreateGitHubClientsOptions {
	baseUrl?: string | undefined;
	fetch?: typeof globalThis.fetch | undefined;
	now?: (() => number) | undefined;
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

	const app = createGitHubClient({
		getToken: getAppJwt,
		logger,
		baseUrl: options?.baseUrl,
		fetch: options?.fetch,
	});

	const installationCache = new Map<
		number,
		{ client: GitHubClient; getToken: () => Promise<string> }
	>();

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
				const response = await app.request<InstallationTokenResponse>(
					"POST /app/installations/{installation_id}/access_tokens",
					{ installation_id: id },
				);
				return response.data;
			},
			...(options?.now ? { now: options.now } : {}),
		});
		const entry = {
			client: createGitHubClient({
				getToken,
				logger,
				baseUrl: options?.baseUrl,
				fetch: options?.fetch,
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

	if (status === 429 || (status === 403 && (remaining === "0" || retryAfter !== undefined))) {
		return { status, retryable: true, message };
	}
	if (status !== null && status >= 500) {
		return { status, retryable: true, message };
	}
	if (status === null) {
		return { status, retryable: true, message };
	}
	return { status, retryable: false, message };
}
