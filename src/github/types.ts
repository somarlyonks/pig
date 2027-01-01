export type ResponseHeaders = Record<string, string>;

export interface GitHubResponse<T = unknown> {
	data: T;
	status: number;
	headers: ResponseHeaders;
	url?: string;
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
