import type { AdmissionPlan } from "../jobs/admission.ts";
import { actorIgnoreReason, isOwnBot, repoServed } from "../jobs/policy.ts";
import type {
	IssueAnchor,
	JobKind,
	JobRequest,
	PullRequestAnchor,
	TriggerContext,
} from "../jobs/types.ts";
import { asRecord } from "../json.ts";
import { parseMentionCommand, type ParsedCommand } from "./commands.ts";
import { extractRepository } from "./extract.ts";

export type WebhookPlan =
	| { kind: "admit"; admission: AdmissionPlan }
	| { kind: "ignore"; reason: string };

interface RepositoryWebhook {
	installationId: number;
	repo: string;
}

interface WebhookContext {
	appSlug: string;
	now: number;
	allowedActors: readonly string[];
	servedRepos: readonly string[];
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

function resolveServedRepository(
	payload: Record<string, unknown>,
	servedRepos: readonly string[],
): { ok: true; repo: RepositoryWebhook } | { ok: false; plan: WebhookPlan } {
	const repoName = extractRepository(payload);
	const installationId = asNumber(asRecord(payload.installation)?.id);
	if (repoName === null || installationId === null) {
		return { ok: false, plan: { kind: "ignore", reason: "missing installation" } };
	}
	if (!repoServed(servedRepos, repoName)) {
		return { ok: false, plan: { kind: "ignore", reason: "repo not served" } };
	}
	return { ok: true, repo: { installationId, repo: repoName } };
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
		idempotencyKey = key,
	): AdmissionPlan => ({
		installationId: input.repo.installationId,
		repo: input.repo.repo,
		jobKind,
		request,
		idempotencyKey,
		maxAttempts,
		chained,
	});

	const control = (
		action: "help" | "cancel" | "notice",
		message: string | null,
	): AdmissionPlan =>
		admit(
			"control",
			{ kind: "control", action, message, source: input.source, ...base },
			1,
			false,
			action === "notice" ? `${input.keyPrefix}:notice` : key,
		);

	switch (command.kind) {
		case "help":
			return control("help", null);
		case "cancel":
			return control("cancel", null);
		case "review": {
			if (input.source.type !== "pull_request") {
				return control(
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
			return control("notice", command.message);
	}
}

interface CommentTarget {
	source: IssueAnchor | PullRequestAnchor;
	threadBody: string | null;
	reviewComment: TriggerContext["reviewComment"];
	keyPrefix: string;
}

function planCommentWebhook(
	payload: Record<string, unknown>,
	ctx: WebhookContext,
	options: {
		malformedReason: string;
		extractTarget: (
			repo: RepositoryWebhook,
			comment: Record<string, unknown>,
			commentId: number,
			body: string,
		) => CommentTarget | null;
	},
): WebhookPlan {
	if (asString(payload.action) !== "created") return { kind: "ignore", reason: "action" };
	const resolved = resolveServedRepository(payload, ctx.servedRepos);
	if (!resolved.ok) return resolved.plan;
	const { repo } = resolved;

	const comment = asRecord(payload.comment);
	const user = asRecord(comment?.user);
	const commentId = asNumber(comment?.id);
	const body = asString(comment?.body);
	const login = asString(user?.login);
	const userType = asString(user?.type);
	const target =
		comment && commentId !== null && body && login
			? options.extractTarget(repo, comment, commentId, body)
			: null;
	if (!comment || commentId === null || !body || !login || !target) {
		return { kind: "ignore", reason: options.malformedReason };
	}
	const actorReason = actorIgnoreReason(ctx.allowedActors, login, { userType });
	if (actorReason) return { kind: "ignore", reason: actorReason };
	const command = parseMentionCommand(body, ctx.appSlug);
	if (!command) return { kind: "ignore", reason: "no mention" };

	return {
		kind: "admit",
		admission: buildCommentAdmission({
			repo,
			actor: login,
			source: target.source,
			threadBody: target.threadBody,
			trigger: {
				commentId,
				commentBody: body,
				commentAuthor: login,
				reviewComment: target.reviewComment,
			},
			command,
			keyPrefix: target.keyPrefix,
			now: ctx.now,
		}),
	};
}

function handleIssueComment(payload: Record<string, unknown>, ctx: WebhookContext): WebhookPlan {
	return planCommentWebhook(payload, ctx, {
		malformedReason: "malformed issue comment",
		extractTarget: (repo, _comment, commentId) => {
			const issue = asRecord(payload.issue);
			const issueNumber = asNumber(issue?.number);
			if (!issue || issueNumber === null) return null;
			return {
				source: asRecord(issue.pull_request)
					? { type: "pull_request", number: issueNumber, title: asString(issue.title) }
					: { type: "issue", number: issueNumber, title: asString(issue.title) },
				threadBody: asString(issue.body),
				reviewComment: null,
				keyPrefix: `comment:${repo.repo}:${commentId}`,
			};
		},
	});
}

function handleReviewComment(payload: Record<string, unknown>, ctx: WebhookContext): WebhookPlan {
	return planCommentWebhook(payload, ctx, {
		malformedReason: "malformed review comment",
		extractTarget: (repo, comment, commentId, body) => {
			const pullRequest = asRecord(payload.pull_request);
			let number = asNumber(pullRequest?.number);
			if (number === null) {
				const pullRequestUrl = asString(comment.pull_request_url);
				const match = pullRequestUrl ? /\/pulls\/(\d+)(?:$|[?#])/.exec(pullRequestUrl) : null;
				number = match?.[1] ? Number(match[1]) : null;
			}
			if (number === null) return null;
			const path = asString(comment.path);
			const line = asNumber(comment.line) ?? asNumber(comment.original_line);
			return {
				source: { type: "pull_request", number, title: asString(pullRequest?.title) },
				threadBody: asString(pullRequest?.body),
				reviewComment: path !== null ? { id: commentId, path, line, body } : null,
				keyPrefix: `review-comment:${repo.repo}:${commentId}`,
			};
		},
	});
}

const AUTO_REVIEW_ACTIONS = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);

function handlePullRequest(payload: Record<string, unknown>, ctx: WebhookContext): WebhookPlan {
	const action = asString(payload.action);
	if (!action || !AUTO_REVIEW_ACTIONS.has(action)) return { kind: "ignore", reason: "action" };
	const resolved = resolveServedRepository(payload, ctx.servedRepos);
	if (!resolved.ok) return resolved.plan;
	const { repo } = resolved;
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
	if (isOwnBot(login, ctx.appSlug)) return { kind: "ignore", reason: "own pull request" };
	// External bots only trigger automatic reviews when explicitly named in
	// PIG_ALLOWED_ACTORS; an empty allowlist never admits bot-authored PRs.
	const actorReason = actorIgnoreReason(ctx.allowedActors, login, {
		userType,
		allowExplicitBot: true,
	});
	if (actorReason) return { kind: "ignore", reason: actorReason };

	const request: JobRequest = {
		kind: "review",
		auto: true,
		headSha,
		focus: null,
		origin: "github",
		actor: login,
		source: { type: "pull_request", number, title: asString(pullRequest.title) },
		trigger: { commentId: null, commentBody: null, commentAuthor: null, reviewComment: null },
		receivedAt: ctx.now,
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
	if (!record) return { kind: "ignore", reason: "non-object payload" };
	const ctx: WebhookContext = { appSlug, now, allowedActors, servedRepos };
	switch (event) {
		case "ping":
			return { kind: "ignore", reason: "ping" };
		case "issue_comment":
			return handleIssueComment(record, ctx);
		case "pull_request_review_comment":
			return handleReviewComment(record, ctx);
		case "pull_request":
			return handlePullRequest(record, ctx);
		default:
			return { kind: "ignore", reason: "event" };
	}
}
