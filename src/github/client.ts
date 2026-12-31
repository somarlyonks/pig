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

type RepoParams = { owner: string; repo: string };
type PageParams = { per_page?: number; page?: number };
type IssueParams = RepoParams & { issue_number: number };
type PullParams = RepoParams & { pull_number: number };

export interface GitHubRestNamespaces {
	apps: {
		listInstallations(params?: PageParams): Promise<GitHubResponse<GitHubInstallation[]>>;
		listReposAccessibleToInstallation(
			params?: PageParams,
		): Promise<GitHubResponse<{ total_count: number; repositories: GitHubRepository[] }>>;
	};
	issues: {
		get(params: IssueParams): Promise<GitHubResponse<GitHubIssue>>;
		listComments(
			params: IssueParams & PageParams & { since?: string },
		): Promise<GitHubResponse<GitHubIssueComment[]>>;
		listForRepo(
			params: RepoParams &
				PageParams & {
					state?: "open" | "closed" | "all";
					creator?: string;
					since?: string;
					sort?: "created" | "updated" | "comments";
					direction?: "asc" | "desc";
				},
		): Promise<GitHubResponse<GitHubIssue[]>>;
		create(
			params: RepoParams & { title: string; body?: string },
		): Promise<GitHubResponse<{ number: number; html_url: string; title: string; body?: string | null }>>;
		createComment(
			params: IssueParams & { body: string },
		): Promise<GitHubResponse<GitHubIssueComment>>;
		updateComment(
			params: RepoParams & { comment_id: number; body: string },
		): Promise<GitHubResponse<GitHubIssueComment>>;
	};
	pulls: {
		get(params: PullParams): Promise<GitHubResponse<GitHubPullRequest>>;
		list(
			params: RepoParams &
				PageParams & {
					head?: string;
					base?: string;
					state?: "open" | "closed" | "all";
					sort?: "created" | "updated" | "popularity" | "long-running";
					direction?: "asc" | "desc";
				},
		): Promise<GitHubResponse<GitHubPullRequest[]>>;
		create(
			params: RepoParams & {
				title: string;
				head: string;
				base: string;
				body?: string;
				draft?: boolean;
			},
		): Promise<GitHubResponse<{ number: number; html_url: string }>>;
		update(
			params: PullParams & {
				title?: string;
				body?: string;
				base?: string;
				state?: "open" | "closed";
			},
		): Promise<GitHubResponse<{ number: number; html_url: string }>>;
		listFiles(params: PullParams & PageParams): Promise<GitHubResponse<GitHubPullRequestFile[]>>;
		listReviews(
			params: PullParams & PageParams,
		): Promise<GitHubResponse<GitHubPullRequestReview[]>>;
		listReviewComments(
			params: PullParams & PageParams,
		): Promise<GitHubResponse<GitHubPullRequestReviewComment[]>>;
		createReview(
			params: PullParams & {
				commit_id?: string;
				body?: string;
				event?: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
				comments?: {
					path: string;
					line?: number;
					side?: "LEFT" | "RIGHT";
					body: string;
				}[];
			},
		): Promise<GitHubResponse<{ id?: number; html_url: string; state?: string }>>;
	};
	reactions: {
		createForIssue(
			params: IssueParams & {
				content: "+1" | "-1" | "laugh" | "confused" | "heart" | "hooray" | "rocket" | "eyes";
			},
		): Promise<GitHubResponse<GitHubReaction>>;
		deleteForIssue(
			params: IssueParams & { reaction_id: number },
		): Promise<GitHubResponse<undefined>>;
	};
	repos: {
		get(params: RepoParams): Promise<GitHubResponse<GitHubRepository>>;
		getContent(
			params: RepoParams & { path: string; ref?: string },
		): Promise<GitHubResponse<GitHubRepoContent>>;
		getCollaboratorPermissionLevel(
			params: RepoParams & { username: string },
		): Promise<GitHubResponse<GitHubCollaboratorPermission>>;
	};
	users: {
		getByUsername(params: { username: string }): Promise<GitHubResponse<GitHubUser>>;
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

function encodeSegment(key: string, segment: string): string {
	if (segment === "." || segment === "..") {
		throw new Error(`Invalid GitHub route parameter "${key}": dot-segments are not allowed`);
	}
	return encodeURIComponent(segment);
}

function encodePathValue(key: string, value: string): string {
	return key === "path"
		? value
				.split("/")
				.map((segment) => encodeSegment(key, segment))
				.join("/")
		: encodeSegment(key, value);
}

function parseRoute(route: string): { method: string; pathTemplate: string; isAbsolute: boolean } {
	const trimmed = route.trim();
	const spaceIndex = trimmed.indexOf(" ");
	const method = spaceIndex === -1 ? "GET" : trimmed.slice(0, spaceIndex).toUpperCase();
	const pathTemplate = spaceIndex === -1 ? trimmed : trimmed.slice(spaceIndex + 1).trim();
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

		const requestHeaders: Record<string, string> = {
			accept: "application/vnd.github+json",
			"user-agent": GITHUB_USER_AGENT,
			"x-github-api-version": GITHUB_API_VERSION,
		};

		if (customHeaders) {
			for (const [key, value] of Object.entries(customHeaders)) {
				if (value !== undefined && value !== null) {
					requestHeaders[key.toLowerCase()] = String(value);
				}
			}
		}

		const token = await options.getToken();
		requestHeaders["authorization"] = `Bearer ${token}`;

		let body: string | undefined;
		if (method === "GET" || method === "HEAD") {
			for (const [key, value] of Object.entries(remaining)) {
				url.searchParams.set(key, String(value));
			}
		} else if (Object.keys(remaining).length > 0) {
			body = JSON.stringify(remaining);
			if (!("content-type" in requestHeaders)) {
				requestHeaders["content-type"] = "application/json";
			}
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
		let data: unknown;
		if (response.status !== 204 && responseHeaders["content-length"] !== "0") {
			const text = await response.text();
			const contentType = responseHeaders["content-type"] ?? "";
			const isPlainText =
				isPlainTextAccept(requestHeaders["accept"]) ||
				(contentType !== "" && !contentType.includes("json"));
			data = isPlainText ? text : text === "" ? undefined : JSON.parse(text);
		}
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
		rest: namespaces,
		request,
		paginate,
	};
}
