import type { Logger } from "../logger.ts";

export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const GITHUB_USER_AGENT = "pig-github-app";
export const MAX_PAGINATION_PAGES = 100;

export type ResponseHeaders = Record<string, string>;

export interface GitHubResponse<T = unknown> {
	data: T;
	status: number;
	headers: ResponseHeaders;
}

export interface GitHubErrorResponse {
	status: number;
	url: string;
	headers: ResponseHeaders;
	data: unknown;
}

export class GitHubRequestError extends Error {
	readonly status: number;
	readonly response: GitHubErrorResponse;

	constructor(message: string, status: number, response: GitHubErrorResponse) {
		super(message);
		this.name = "GitHubRequestError";
		this.status = status;
		this.response = response;
	}
}

export interface GitHubUser {
	id: number;
	login: string;
}

export interface GitHubInstallation {
	id: number;
	suspended_at?: string | null;
	account?: { login?: string | null } | null;
}

export interface GitHubRepository {
	full_name: string;
	default_branch: string;
	archived: boolean;
}

export interface GitHubRepoContentFile {
	type: "file";
	content: string;
	encoding?: string;
	path?: string;
	name?: string;
}

export interface GitHubRepoContentEntry {
	type: string;
	path?: string;
	name?: string;
}

export type GitHubRepoContent =
	| GitHubRepoContentFile
	| GitHubRepoContentEntry
	| GitHubRepoContentEntry[];

export interface GitHubCollaboratorPermission {
	permission: string;
	role_name?: string;
}

export interface GitHubIssue {
	number: number;
	title: string;
	body?: string | null;
	state: string;
	html_url?: string;
	user?: { login: string } | null;
	pull_request?: Record<string, unknown>;
}

export interface GitHubIssueComment {
	id: number;
	body?: string | null;
	html_url?: string;
	user?: { login: string } | null;
}

export interface GitHubPullRequest {
	number: number;
	state: string;
	merged: boolean;
	draft?: boolean;
	changed_files?: number;
	title: string;
	body: string | null;
	html_url: string;
	user: { login: string } | null;
	base: { ref: string; sha: string };
	head: { ref: string; sha: string; repo?: { full_name: string } | null };
}

export interface GitHubPullRequestFile {
	filename: string;
	status: string;
	additions: number;
	deletions: number;
}

export interface GitHubPullRequestReview {
	id?: number;
	user?: { login?: string } | null;
	commit_id?: string | null;
	state: string;
	html_url: string;
	body: string;
}

export interface GitHubPullRequestReviewComment {
	id?: number;
	path: string;
	line?: number | null;
	original_line?: number | null;
	user?: { login?: string } | null;
	body: string;
}

export interface GitHubReaction {
	id: number;
	content?: string;
}

export type PaginatedItem<D> = D extends readonly (infer U)[]
	? U
	: D extends { repositories: readonly (infer U)[] }
		? U
		: never;

export interface GitHubRestNamespaces {
	apps: {
		listInstallations(params?: {
			per_page?: number;
			page?: number;
		}): Promise<GitHubResponse<GitHubInstallation[]>>;
		listReposAccessibleToInstallation(params?: {
			per_page?: number;
			page?: number;
		}): Promise<GitHubResponse<{ total_count: number; repositories: GitHubRepository[] }>>;
	};
	issues: {
		get(params: {
			owner: string;
			repo: string;
			issue_number: number;
		}): Promise<GitHubResponse<GitHubIssue>>;
		listComments(params: {
			owner: string;
			repo: string;
			issue_number: number;
			per_page?: number;
			page?: number;
			since?: string;
		}): Promise<GitHubResponse<GitHubIssueComment[]>>;
		listForRepo(params: {
			owner: string;
			repo: string;
			state?: "open" | "closed" | "all";
			creator?: string;
			since?: string;
			sort?: "created" | "updated" | "comments";
			direction?: "asc" | "desc";
			per_page?: number;
			page?: number;
		}): Promise<GitHubResponse<GitHubIssue[]>>;
		create(params: {
			owner: string;
			repo: string;
			title: string;
			body?: string;
		}): Promise<GitHubResponse<{ number: number; html_url: string; title: string; body?: string | null }>>;
		createComment(params: {
			owner: string;
			repo: string;
			issue_number: number;
			body: string;
		}): Promise<GitHubResponse<GitHubIssueComment>>;
		updateComment(params: {
			owner: string;
			repo: string;
			comment_id: number;
			body: string;
		}): Promise<GitHubResponse<GitHubIssueComment>>;
	};
	pulls: {
		get(params: {
			owner: string;
			repo: string;
			pull_number: number;
		}): Promise<GitHubResponse<GitHubPullRequest>>;
		list(params: {
			owner: string;
			repo: string;
			head?: string;
			base?: string;
			state?: "open" | "closed" | "all";
			sort?: "created" | "updated" | "popularity" | "long-running";
			direction?: "asc" | "desc";
			per_page?: number;
			page?: number;
		}): Promise<GitHubResponse<GitHubPullRequest[]>>;
		create(params: {
			owner: string;
			repo: string;
			title: string;
			head: string;
			base: string;
			body?: string;
			draft?: boolean;
		}): Promise<GitHubResponse<{ number: number; html_url: string }>>;
		update(params: {
			owner: string;
			repo: string;
			pull_number: number;
			title?: string;
			body?: string;
			base?: string;
			state?: "open" | "closed";
		}): Promise<GitHubResponse<{ number: number; html_url: string }>>;
		listFiles(params: {
			owner: string;
			repo: string;
			pull_number: number;
			per_page?: number;
			page?: number;
		}): Promise<GitHubResponse<GitHubPullRequestFile[]>>;
		listReviews(params: {
			owner: string;
			repo: string;
			pull_number: number;
			per_page?: number;
			page?: number;
		}): Promise<GitHubResponse<GitHubPullRequestReview[]>>;
		listReviewComments(params: {
			owner: string;
			repo: string;
			pull_number: number;
			per_page?: number;
			page?: number;
		}): Promise<GitHubResponse<GitHubPullRequestReviewComment[]>>;
		createReview(params: {
			owner: string;
			repo: string;
			pull_number: number;
			commit_id?: string;
			body?: string;
			event?: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
			comments?: {
				path: string;
				line?: number;
				side?: "LEFT" | "RIGHT";
				body: string;
			}[];
		}): Promise<GitHubResponse<{ id?: number; html_url: string; state?: string }>>;
	};
	reactions: {
		createForIssue(params: {
			owner: string;
			repo: string;
			issue_number: number;
			content: "+1" | "-1" | "laugh" | "confused" | "heart" | "hooray" | "rocket" | "eyes";
		}): Promise<GitHubResponse<GitHubReaction>>;
		deleteForIssue(params: {
			owner: string;
			repo: string;
			issue_number: number;
			reaction_id: number;
		}): Promise<GitHubResponse<undefined>>;
	};
	repos: {
		get(params: {
			owner: string;
			repo: string;
		}): Promise<GitHubResponse<GitHubRepository>>;
		getContent(params: {
			owner: string;
			repo: string;
			path: string;
			ref?: string;
		}): Promise<GitHubResponse<GitHubRepoContent>>;
		getCollaboratorPermissionLevel(params: {
			owner: string;
			repo: string;
			username: string;
		}): Promise<GitHubResponse<GitHubCollaboratorPermission>>;
	};
	users: {
		getByUsername(params: {
			username: string;
		}): Promise<GitHubResponse<GitHubUser>>;
	};
}

export interface GitHubClient extends GitHubRestNamespaces {
	rest: GitHubRestNamespaces;
	request<T = unknown>(
		route: string,
		params?: Record<string, unknown>,
	): Promise<GitHubResponse<T>>;
	paginate<P, D>(
		endpoint: (params?: P) => Promise<GitHubResponse<D>>,
		params?: P,
	): Promise<PaginatedItem<D>[]>;
}

export interface CreateGitHubClientOptions {
	getToken: () => Promise<string>;
	logger?: Logger | undefined;
	baseUrl?: string | undefined;
	fetch?: typeof globalThis.fetch | undefined;
}

function encodePathValue(key: string, value: string): string {
	if (key === "path") {
		return value
			.split("/")
			.map((segment) => {
				if (segment === "." || segment === "..") {
					throw new Error(`Invalid GitHub route parameter "${key}": dot-segments are not allowed`);
				}
				return encodeURIComponent(segment);
			})
			.join("/");
	}
	if (value === "." || value === "..") {
		throw new Error(`Invalid GitHub route parameter "${key}": dot-segments are not allowed`);
	}
	return encodeURIComponent(value);
}

function parseRoute(route: string): { method: string; pathTemplate: string; isAbsolute: boolean } {
	const trimmed = route.trim();
	const spaceIndex = trimmed.indexOf(" ");
	if (spaceIndex === -1) {
		const isAbsolute = trimmed.startsWith("https://") || trimmed.startsWith("http://");
		return { method: "GET", pathTemplate: trimmed, isAbsolute };
	}
	const method = trimmed.slice(0, spaceIndex).toUpperCase();
	const pathTemplate = trimmed.slice(spaceIndex + 1).trim();
	const isAbsolute = pathTemplate.startsWith("https://") || pathTemplate.startsWith("http://");
	return { method, pathTemplate, isAbsolute };
}

function collectResponseHeaders(headers: Headers): ResponseHeaders {
	const result: ResponseHeaders = {};
	headers.forEach((value, key) => {
		result[key.toLowerCase()] = value;
	});
	return result;
}

function extractNextLink(linkHeader: string | undefined): string | null {
	if (!linkHeader) return null;
	const match = /<([^>]+)>\s*;\s*[^,]*\brel="?next"?/i.exec(linkHeader);
	return match?.[1] ?? null;
}

function extractPageItems(data: unknown): unknown[] {
	if (Array.isArray(data)) return data;
	if (data && typeof data === "object" && "repositories" in data) {
		const repos = (data as { repositories?: unknown }).repositories;
		if (Array.isArray(repos)) return repos;
	}
	return [];
}

function isPlainTextAccept(accept: string | undefined): boolean {
	if (!accept) return false;
	const lower = accept.toLowerCase();
	return (
		lower.includes("application/vnd.github.diff") ||
		lower.includes("application/vnd.github.patch") ||
		lower.includes("application/vnd.github.raw") ||
		lower.startsWith("text/")
	);
}

export function createGitHubClient(options: CreateGitHubClientOptions): GitHubClient {
	const baseUrl = (options.baseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, "");
	const baseOrigin = new URL(baseUrl).origin;
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const logger = options.logger;
	const responseUrls = new WeakMap<GitHubResponse<unknown>, string>();

	function recordResponse<T>(response: GitHubResponse<T>, url: string): GitHubResponse<T> {
		responseUrls.set(response, url);
		return response;
	}

	async function request<T = unknown>(
		route: string,
		params?: Record<string, unknown>,
	): Promise<GitHubResponse<T>> {
		const { method, pathTemplate, isAbsolute } = parseRoute(route);
		const usedKeys = new Set<string>();
		const interpolatedPath = pathTemplate.replace(/\{([^}]+)\}/g, (_match, rawKey: string) => {
			const value = params?.[rawKey];
			if (value === undefined || value === null) {
				throw new Error(`Missing required GitHub route parameter: ${rawKey}`);
			}
			usedKeys.add(rawKey);
			return encodePathValue(rawKey, String(value));
		});

		const remaining: Record<string, unknown> = {};
		let customHeaders: Record<string, unknown> | undefined;
		if (params) {
			for (const [key, value] of Object.entries(params)) {
				if (usedKeys.has(key) || value === undefined) continue;
				if (key === "headers" && value && typeof value === "object" && !Array.isArray(value)) {
					customHeaders = value as Record<string, unknown>;
					continue;
				}
				remaining[key] = value;
			}
		}

		const url = isAbsolute
			? new URL(interpolatedPath)
			: new URL(
					`${baseUrl}${interpolatedPath.startsWith("/") ? interpolatedPath : `/${interpolatedPath}`}`,
				);

		const headersMap = new Map<string, string>([
			["accept", "application/vnd.github+json"],
			["user-agent", GITHUB_USER_AGENT],
			["x-github-api-version", GITHUB_API_VERSION],
		]);

		if (customHeaders) {
			for (const [key, value] of Object.entries(customHeaders)) {
				if (value !== undefined && value !== null) {
					headersMap.set(key.toLowerCase(), String(value));
				}
			}
		}

		const token = await options.getToken();
		headersMap.set("authorization", `Bearer ${token}`);

		let body: string | undefined;
		if (method === "GET" || method === "HEAD") {
			for (const [key, value] of Object.entries(remaining)) {
				url.searchParams.set(key, String(value));
			}
		} else if (Object.keys(remaining).length > 0) {
			body = JSON.stringify(remaining);
			if (!headersMap.has("content-type")) {
				headersMap.set("content-type", "application/json");
			}
		}

		const requestHeaders: Record<string, string> = {};
		for (const [key, value] of headersMap) {
			requestHeaders[key] = value;
		}

		const response = await fetchImpl(url.toString(), {
			method,
			headers: requestHeaders,
			...(body !== undefined ? { body } : {}),
		});

		const responseHeaders = collectResponseHeaders(response.headers);

		if (!response.ok) {
			const rawText = await response.text().catch(() => "");
			let parsedData: unknown = rawText;
			let message = rawText.trim() || `GitHub API request failed with status ${response.status}`;
			if (rawText) {
				try {
					const parsed = JSON.parse(rawText) as { message?: unknown };
					parsedData = parsed;
					if (typeof parsed.message === "string" && parsed.message.trim() !== "") {
						message = parsed.message;
					}
				} catch {
					// Keep raw text error body.
				}
			}
			// Route non-2xx diagnostics to debug so expected 404s like an absent
			// .pig.yml do not pollute info/warn logs.
			logger?.debug(`${method} ${url.pathname} - ${response.status} - ${message}`);
			throw new GitHubRequestError(message, response.status, {
				status: response.status,
				url: url.toString(),
				headers: responseHeaders,
				data: parsedData,
			});
		}

		const resolvedUrl = url.toString();
		if (response.status === 204 || responseHeaders["content-length"] === "0") {
			return recordResponse(
				{
					data: undefined as T,
					status: response.status,
					headers: responseHeaders,
				},
				resolvedUrl,
			);
		}

		const requestedAccept = headersMap.get("accept");
		const contentType = responseHeaders["content-type"] ?? "";
		if (isPlainTextAccept(requestedAccept) || (contentType !== "" && !contentType.includes("json"))) {
			const text = await response.text();
			return recordResponse(
				{
					data: text as T,
					status: response.status,
					headers: responseHeaders,
				},
				resolvedUrl,
			);
		}

		const text = await response.text();
		const data = text === "" ? undefined : JSON.parse(text);
		return recordResponse(
			{
				data: data as T,
				status: response.status,
				headers: responseHeaders,
			},
			resolvedUrl,
		);
	}

	async function paginate<P, D>(
		endpoint: (params?: P) => Promise<GitHubResponse<D>>,
		params?: P,
	): Promise<PaginatedItem<D>[]> {
		const results: unknown[] = [];
		const visited = new Set<string>();
		let response: GitHubResponse<unknown> = await endpoint(params);
		const initialUrl = responseUrls.get(response);
		if (initialUrl) {
			visited.add(initialUrl);
		}
		results.push(...extractPageItems(response.data));

		let pages = 1;
		let nextUrl = extractNextLink(response.headers["link"]);
		while (nextUrl && pages < MAX_PAGINATION_PAGES) {
			const parsedNext = new URL(nextUrl, `${baseUrl}/`);
			if (parsedNext.origin !== baseOrigin) {
				throw new Error(
					`Refusing to follow cross-origin GitHub pagination link: ${parsedNext.origin}`,
				);
			}
			const resolvedNext = parsedNext.toString();
			if (visited.has(resolvedNext)) {
				logger?.debug(`Stopping GitHub pagination on repeated link: ${parsedNext.pathname}`);
				break;
			}
			visited.add(resolvedNext);
			response = await request(resolvedNext);
			pages += 1;
			results.push(...extractPageItems(response.data));
			nextUrl = extractNextLink(response.headers["link"]);
		}

		return results as PaginatedItem<D>[];
	}

	const namespaces: GitHubRestNamespaces = {
		apps: {
			listInstallations: (params) =>
				request<GitHubInstallation[]>("GET /app/installations", params),
			listReposAccessibleToInstallation: (params) =>
				request<{ total_count: number; repositories: GitHubRepository[] }>(
					"GET /installation/repositories",
					params,
				),
		},
		issues: {
			get: (params) =>
				request<GitHubIssue>("GET /repos/{owner}/{repo}/issues/{issue_number}", params),
			listComments: (params) =>
				request<GitHubIssueComment[]>(
					"GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
					params,
				),
			listForRepo: (params) =>
				request<GitHubIssue[]>("GET /repos/{owner}/{repo}/issues", params),
			create: (params) =>
				request<{ number: number; html_url: string; title: string; body?: string | null }>(
					"POST /repos/{owner}/{repo}/issues",
					params,
				),
			createComment: (params) =>
				request<GitHubIssueComment>(
					"POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
					params,
				),
			updateComment: (params) =>
				request<GitHubIssueComment>(
					"PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}",
					params,
				),
		},
		pulls: {
			get: (params) =>
				request<GitHubPullRequest>("GET /repos/{owner}/{repo}/pulls/{pull_number}", params),
			list: (params) =>
				request<GitHubPullRequest[]>("GET /repos/{owner}/{repo}/pulls", params),
			create: (params) =>
				request<{ number: number; html_url: string }>(
					"POST /repos/{owner}/{repo}/pulls",
					params,
				),
			update: (params) =>
				request<{ number: number; html_url: string }>(
					"PATCH /repos/{owner}/{repo}/pulls/{pull_number}",
					params,
				),
			listFiles: (params) =>
				request<GitHubPullRequestFile[]>(
					"GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
					params,
				),
			listReviews: (params) =>
				request<GitHubPullRequestReview[]>(
					"GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
					params,
				),
			listReviewComments: (params) =>
				request<GitHubPullRequestReviewComment[]>(
					"GET /repos/{owner}/{repo}/pulls/{pull_number}/comments",
					params,
				),
			createReview: (params) =>
				request<{ id?: number; html_url: string; state?: string }>(
					"POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
					params,
				),
		},
		reactions: {
			createForIssue: (params) =>
				request<GitHubReaction>(
					"POST /repos/{owner}/{repo}/issues/{issue_number}/reactions",
					params,
				),
			deleteForIssue: (params) =>
				request<undefined>(
					"DELETE /repos/{owner}/{repo}/issues/{issue_number}/reactions/{reaction_id}",
					params,
				),
		},
		repos: {
			get: (params) => request<GitHubRepository>("GET /repos/{owner}/{repo}", params),
			getContent: (params) =>
				request<GitHubRepoContent>("GET /repos/{owner}/{repo}/contents/{path}", params),
			getCollaboratorPermissionLevel: (params) =>
				request<GitHubCollaboratorPermission>(
					"GET /repos/{owner}/{repo}/collaborators/{username}/permission",
					params,
				),
		},
		users: {
			getByUsername: (params) => request<GitHubUser>("GET /users/{username}", params),
		},
	};

	return {
		...namespaces,
		rest: namespaces,
		request,
		paginate,
	};
}
