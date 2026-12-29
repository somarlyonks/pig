import type {
	IssueAnchor,
	JobKind,
	JobRequest,
	PullRequestAnchor,
	TriggerContext,
} from "../jobs/types.ts";
import { servesRepo } from "../repositories.ts";
import { extractRepository } from "./extract.ts";
import { parseMentionCommand, type ParsedCommand } from "./commands.ts";
import { asRecord } from "../json.ts";

export interface AdmissionPlan {
	installationId: number;
	repo: string;
	jobKind: JobKind;
	request: JobRequest;
	idempotencyKey: string;
	maxAttempts: number;
	chained: boolean;
}

export type WebhookPlan =
	| { kind: "admit"; admission: AdmissionPlan }
	| { kind: "ignore"; reason: string };

interface RepositoryWebhook {
	installationId: number;
	repo: string;
}

function isExplicitlyAllowed(allowedActors: readonly string[], login: string): boolean {
	const normalized = login.toLowerCase();
	return allowedActors.some((actor) => actor.toLowerCase() === normalized);
}

/** An empty allowlist means "anyone the repository authorizes". */
function actorAllowed(allowedActors: readonly string[], login: string): boolean {
	if (allowedActors.length === 0) return true;
	return isExplicitlyAllowed(allowedActors, login);
}

/** An empty list means "every repository this installation covers". */
function repoServed(servedRepos: readonly string[], repo: string): boolean {
	if (servedRepos.length === 0) return true;
	return servesRepo(servedRepos, repo);
}

const MAX_THREAD_BODY_EXCERPT = 4000;

interface CommandJobInput {
	repo: RepositoryWebhook;
	actor: string;
	source: IssueAnchor | PullRequestAnchor;
	threadBody: string | null;
	trigger: TriggerContext;
	command: ParsedCommand;
	keyPrefix: string;
	now: number;
}

function asString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function resolveRepository(payload: Record<string, unknown>): RepositoryWebhook | null {
	const repo = extractRepository(payload);
	const installationId = asNumber(asRecord(payload.installation)?.id);
	if (repo === null || installationId === null) {
		return null;
	}
	return { installationId, repo };
}

function isOwnBot(login: string, appSlug: string): boolean {
	return login.toLowerCase() === `${appSlug.toLowerCase()}[bot]`;
}

function isBot(login: string, type: string | null, appSlug: string): boolean {
	if (type === "Bot") return true;
	if (login.toLowerCase().endsWith("[bot]")) return true;
	return isOwnBot(login, appSlug);
}

function controlAdmission(
	input: CommandJobInput,
	action: "help" | "cancel" | "notice",
	message: string | null,
): AdmissionPlan {
	const request: JobRequest = {
		kind: "control",
		action,
		message,
		origin: "github",
		actor: input.actor,
		source: input.source,
		trigger: input.trigger,
		receivedAt: input.now,
	};
	return {
		installationId: input.repo.installationId,
		repo: input.repo.repo,
		jobKind: "control",
		request,
		idempotencyKey: `${input.keyPrefix}:${action === "notice" ? "notice" : input.command.kind}`,
		maxAttempts: 1,
		chained: false,
	};
}

function buildCommentAdmission(input: CommandJobInput): AdmissionPlan {
	const command = input.command;
	const key = `${input.keyPrefix}:${command.kind === "invalid" ? "notice" : command.kind}`;
	const base = {
		origin: "github" as const,
		actor: input.actor,
		trigger: input.trigger,
		receivedAt: input.now,
	};

	const admit = (
		jobKind: JobKind,
		request: JobRequest,
		maxAttempts: number,
		chained = true,
	): AdmissionPlan => ({
		installationId: input.repo.installationId,
		repo: input.repo.repo,
		jobKind,
		request,
		idempotencyKey: key,
		maxAttempts,
		chained,
	});

	switch (command.kind) {
		case "help":
			return controlAdmission(input, "help", null);
		case "cancel":
			return { ...controlAdmission(input, "cancel", null), idempotencyKey: key };
		case "review": {
			if (input.source.type !== "pull_request") {
				return controlAdmission(
					input,
					"notice",
					"Reviews run on pull requests. Comment `@pig review` on a PR to review it.",
				);
			}
			return admit(
				"review",
				{
					kind: "review",
					auto: false,
					headSha: null,
					focus: command.focus,
					source: input.source,
					...base,
				},
				2,
			);
		}
		case "intent": {
			const excerpt = input.threadBody?.trim().slice(0, MAX_THREAD_BODY_EXCERPT) ?? "";
			return admit(
				"intent",
				{
					kind: "intent",
					text: command.text,
					source: input.source,
					...(excerpt ? { threadBody: excerpt } : {}),
					...base,
				},
				2,
				// Intent classification runs immediately without waiting behind active coding jobs;
				// coding intents attach to the repository serial chain after classification.
				false,
			);
		}
		case "work":
			return admit(
				"work",
				{
					kind: "work",
					target: input.source.type === "pull_request" ? "head" : "new",
					instructions: command.instructions,
					source: input.source,
					...base,
				},
				2,
			);
		case "invalid":
			return controlAdmission(input, "notice", command.message);
	}
}

function handleIssueComment(
	payload: Record<string, unknown>,
	appSlug: string,
	now: number,
	allowedActors: readonly string[],
	servedRepos: readonly string[],
): WebhookPlan {
	if (asString(payload.action) !== "created") {
		return { kind: "ignore", reason: "action" };
	}
	const repo = resolveRepository(payload);
	if (!repo) return { kind: "ignore", reason: "missing installation" };
	if (!repoServed(servedRepos, repo.repo)) {
		return { kind: "ignore", reason: "repo not served" };
	}

	const issue = asRecord(payload.issue);
	const comment = asRecord(payload.comment);
	const user = asRecord(comment?.user);
	const issueNumber = asNumber(issue?.number);
	const commentId = asNumber(comment?.id);
	const body = asString(comment?.body);
	const login = asString(user?.login);
	const userType = asString(user?.type);
	if (!issue || !comment || issueNumber === null || commentId === null || !body || !login) {
		return { kind: "ignore", reason: "malformed issue comment" };
	}
	if (isBot(login, userType, appSlug)) {
		return { kind: "ignore", reason: "bot author" };
	}
	if (!actorAllowed(allowedActors, login)) {
		return { kind: "ignore", reason: "actor not allowed" };
	}
	const command = parseMentionCommand(body, appSlug);
	if (!command) return { kind: "ignore", reason: "no mention" };

	const source: IssueAnchor | PullRequestAnchor = asRecord(issue.pull_request)
		? { type: "pull_request", number: issueNumber, title: asString(issue.title) }
		: { type: "issue", number: issueNumber, title: asString(issue.title) };
	const trigger: TriggerContext = {
		commentId,
		commentBody: body,
		commentAuthor: login,
		reviewComment: null,
	};
	return {
		kind: "admit",
		admission: buildCommentAdmission({
			repo,
			actor: login,
			source,
			threadBody: asString(issue.body),
			trigger,
			command,
			keyPrefix: `comment:${repo.repo}:${commentId}`,
			now,
		}),
	};
}

function handleReviewComment(
	payload: Record<string, unknown>,
	appSlug: string,
	now: number,
	allowedActors: readonly string[],
	servedRepos: readonly string[],
): WebhookPlan {
	if (asString(payload.action) !== "created") {
		return { kind: "ignore", reason: "action" };
	}
	const repo = resolveRepository(payload);
	if (!repo) return { kind: "ignore", reason: "missing installation" };
	if (!repoServed(servedRepos, repo.repo)) {
		return { kind: "ignore", reason: "repo not served" };
	}

	const comment = asRecord(payload.comment);
	const user = asRecord(comment?.user);
	const pullRequest = asRecord(payload.pull_request);
	const commentId = asNumber(comment?.id);
	const body = asString(comment?.body);
	const login = asString(user?.login);
	const userType = asString(user?.type);
	let number = asNumber(pullRequest?.number);
	if (number === null) {
		const pullRequestUrl = asString(comment?.pull_request_url);
		const match = pullRequestUrl ? /\/pulls\/(\d+)(?:$|[?#])/.exec(pullRequestUrl) : null;
		number = match?.[1] ? Number(match[1]) : null;
	}
	if (!comment || commentId === null || number === null || !body || !login) {
		return { kind: "ignore", reason: "malformed review comment" };
	}
	if (isBot(login, userType, appSlug)) {
		return { kind: "ignore", reason: "bot author" };
	}
	if (!actorAllowed(allowedActors, login)) {
		return { kind: "ignore", reason: "actor not allowed" };
	}
	const command = parseMentionCommand(body, appSlug);
	if (!command) return { kind: "ignore", reason: "no mention" };

	const path = asString(comment.path);
	const line = asNumber(comment.line) ?? asNumber(comment.original_line);
	const trigger: TriggerContext = {
		commentId,
		commentBody: body,
		commentAuthor: login,
		reviewComment:
			path !== null
				? {
						id: commentId,
						path,
						line,
						body,
					}
				: null,
	};
	return {
		kind: "admit",
		admission: buildCommentAdmission({
			repo,
			actor: login,
			source: { type: "pull_request", number, title: asString(pullRequest?.title) },
			threadBody: asString(pullRequest?.body),
			trigger,
			command,
			keyPrefix: `review-comment:${repo.repo}:${commentId}`,
			now,
		}),
	};
}

const AUTO_REVIEW_ACTIONS = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);

function handlePullRequest(
	payload: Record<string, unknown>,
	appSlug: string,
	now: number,
	allowedActors: readonly string[],
	servedRepos: readonly string[],
): WebhookPlan {
	const action = asString(payload.action);
	if (!action || !AUTO_REVIEW_ACTIONS.has(action)) {
		return { kind: "ignore", reason: "action" };
	}
	const repo = resolveRepository(payload);
	if (!repo) return { kind: "ignore", reason: "missing installation" };
	if (!repoServed(servedRepos, repo.repo)) {
		return { kind: "ignore", reason: "repo not served" };
	}
	const pullRequest = asRecord(payload.pull_request);
	const head = asRecord(pullRequest?.head);
	const user = asRecord(pullRequest?.user);
	const number = asNumber(pullRequest?.number);
	const headSha = asString(head?.sha);
	const login = asString(user?.login);
	const userType = asString(user?.type);
	if (!pullRequest || number === null || !headSha || !login) {
		return { kind: "ignore", reason: "malformed pull request" };
	}
	if (isOwnBot(login, appSlug)) {
		return { kind: "ignore", reason: "own pull request" };
	}
	if (isBot(login, userType, appSlug)) {
		// External bots only trigger automatic reviews when explicitly named in
		// PIG_ALLOWED_ACTORS; an empty allowlist never admits bot-authored PRs.
		if (!isExplicitlyAllowed(allowedActors, login)) {
			return { kind: "ignore", reason: "bot author" };
		}
	} else if (!actorAllowed(allowedActors, login)) {
		return { kind: "ignore", reason: "actor not allowed" };
	}

	const request: JobRequest = {
		kind: "review",
		auto: true,
		headSha,
		focus: null,
		origin: "github",
		actor: login,
		source: {
			type: "pull_request",
			number,
			title: asString(pullRequest.title),
		},
		trigger: {
			commentId: null,
			commentBody: null,
			commentAuthor: null,
			reviewComment: null,
		},
		receivedAt: now,
	};
	return {
		kind: "admit",
		admission: {
			installationId: repo.installationId,
			repo: repo.repo,
			jobKind: "review",
			request,
			idempotencyKey: `auto-review:${repo.repo}:${number}:${headSha}${action === "ready_for_review" ? ":ready" : ""}`,
			maxAttempts: 2,
			chained: true,
		},
	};
}

export function planWebhook(
	event: string,
	payload: unknown,
	appSlug: string,
	now = Date.now(),
	allowedActors: readonly string[] = [],
	servedRepos: readonly string[] = [],
): WebhookPlan {
	const record = asRecord(payload);
	if (!record) {
		return { kind: "ignore", reason: "non-object payload" };
	}
	switch (event) {
		case "ping":
			return { kind: "ignore", reason: "ping" };
		case "issue_comment":
			return handleIssueComment(record, appSlug, now, allowedActors, servedRepos);
		case "pull_request_review_comment":
			return handleReviewComment(record, appSlug, now, allowedActors, servedRepos);
		case "pull_request":
			return handlePullRequest(record, appSlug, now, allowedActors, servedRepos);
		default:
			return { kind: "ignore", reason: "event" };
	}
}
