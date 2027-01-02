import type { Logger } from "../logger.ts";
import { createPaginator, type PaginateOptions } from "./paginate.ts";
import {
	createGitHubTransport,
	DEFAULT_GITHUB_API_URL,
	type GitHubRequestErrorInfo,
} from "./transport.ts";
import type { GitHubResponse, GitHubRestNamespaces, PaginatedItem } from "./types.ts";

export * from "./concurrency.ts";
export {
	DEFAULT_PAGINATION_CONCURRENCY,
	MAX_PAGINATION_PAGES,
	type PaginateOptions,
} from "./paginate.ts";
export {
	DEFAULT_GITHUB_API_URL,
	GITHUB_API_VERSION,
	GITHUB_USER_AGENT,
	type GitHubRequestErrorInfo,
} from "./transport.ts";
export * from "./types.ts";

export interface GitHubClient extends GitHubRestNamespaces {
	request<T = unknown>(
		route: string,
		params?: Record<string, unknown>,
	): Promise<GitHubResponse<T>>;
	paginate<P, D>(
		endpoint: (params?: P) => Promise<GitHubResponse<D>>,
		params?: P,
		options?: PaginateOptions,
	): Promise<PaginatedItem<D>[]>;
}

export interface CreateGitHubClientOptions {
	getToken: () => Promise<string>;
	logger?: Logger | undefined;
	baseUrl?: string | undefined;
	fetch?: typeof globalThis.fetch | undefined;
	onError?: ((info: GitHubRequestErrorInfo) => void) | undefined;
}

export function createGitHubClient(options: CreateGitHubClientOptions): GitHubClient {
	const baseUrl = (options.baseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, "");
	const request = createGitHubTransport({
		getToken: options.getToken,
		baseUrl,
		fetch: options.fetch,
		logger: options.logger,
		onError: options.onError,
	});
	const paginate = createPaginator({
		baseUrl,
		request,
		logger: options.logger,
	});

	const endpoint =
		<R>(route: string) =>
		(params?: Record<string, unknown>) =>
			request<R>(route, params);

	const namespaces: GitHubRestNamespaces = {
		apps: {
			listInstallations: endpoint("GET /app/installations"),
			listReposAccessibleToInstallation: endpoint("GET /installation/repositories"),
		},
		issues: {
			get: endpoint("GET /repos/{owner}/{repo}/issues/{issue_number}"),
			listComments: endpoint("GET /repos/{owner}/{repo}/issues/{issue_number}/comments"),
			listForRepo: endpoint("GET /repos/{owner}/{repo}/issues"),
			create: endpoint("POST /repos/{owner}/{repo}/issues"),
			createComment: endpoint("POST /repos/{owner}/{repo}/issues/{issue_number}/comments"),
			updateComment: endpoint("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}"),
		},
		pulls: {
			get: endpoint("GET /repos/{owner}/{repo}/pulls/{pull_number}"),
			list: endpoint("GET /repos/{owner}/{repo}/pulls"),
			create: endpoint("POST /repos/{owner}/{repo}/pulls"),
			update: endpoint("PATCH /repos/{owner}/{repo}/pulls/{pull_number}"),
			listFiles: endpoint("GET /repos/{owner}/{repo}/pulls/{pull_number}/files"),
			listReviews: endpoint("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews"),
			listReviewComments: endpoint("GET /repos/{owner}/{repo}/pulls/{pull_number}/comments"),
			createReview: endpoint("POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews"),
		},
		reactions: {
			createForIssue: endpoint("POST /repos/{owner}/{repo}/issues/{issue_number}/reactions"),
			deleteForIssue: endpoint(
				"DELETE /repos/{owner}/{repo}/issues/{issue_number}/reactions/{reaction_id}",
			),
		},
		repos: {
			get: endpoint("GET /repos/{owner}/{repo}"),
			getContent: endpoint("GET /repos/{owner}/{repo}/contents/{path}"),
			getCollaboratorPermissionLevel: endpoint(
				"GET /repos/{owner}/{repo}/collaborators/{username}/permission",
			),
		},
		users: {
			getByUsername: endpoint("GET /users/{username}"),
		},
	};

	return {
		...namespaces,
		request,
		paginate,
	};
}
