import {
	CONTROL_ACTIONS,
	JOB_KINDS,
	JOB_ORIGINS,
	SOURCE_TYPES,
	WORK_TARGETS,
	type ControlAction,
	type IssueAnchor,
	type JobKind,
	type JobOrigin,
	type JobRequest,
	type JobSource,
	type PullRequestAnchor,
	type ReviewCommentContext,
	type SourceType,
	type TriggerContext,
	type WorkTarget,
} from "../jobs/types.ts";
import { isRepositoryName, servesRepo } from "../repositories.ts";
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

const JOB_KIND_SET: ReadonlySet<string> = new Set(JOB_KINDS);
const JOB_ORIGIN_SET: ReadonlySet<string> = new Set(JOB_ORIGINS);
const SOURCE_TYPE_SET: ReadonlySet<string> = new Set(SOURCE_TYPES);
const WORK_TARGET_SET: ReadonlySet<string> = new Set(WORK_TARGETS);
const CONTROL_ACTION_SET: ReadonlySet<string> = new Set(CONTROL_ACTIONS);

function isOneOf<T extends string>(set: ReadonlySet<string>, value: unknown): value is T {
	return typeof value === "string" && set.has(value);
}

function isInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value);
}

function isNullableString(value: unknown): value is string | null {
	return value === null || typeof value === "string";
}

function isReviewCommentContext(value: unknown): value is ReviewCommentContext {
	const comment = asRecord(value);
	if (!comment) return false;
	return (
		isInteger(comment.id) &&
		typeof comment.path === "string" &&
		(comment.line === null || isInteger(comment.line)) &&
		typeof comment.body === "string"
	);
}

function isTriggerContext(value: unknown): value is TriggerContext {
	const trigger = asRecord(value);
	if (!trigger) return false;
	return (
		(trigger.commentId === null || isInteger(trigger.commentId)) &&
		isNullableString(trigger.commentBody) &&
		isNullableString(trigger.commentAuthor) &&
		(trigger.reviewComment === null || isReviewCommentContext(trigger.reviewComment))
	);
}

function isJobSource(value: unknown): value is JobSource {
	const source = asRecord(value);
	if (!source || !isOneOf<SourceType>(SOURCE_TYPE_SET, source.type)) {
		return false;
	}
	switch (source.type) {
		case "issue":
		case "pull_request":
			return isInteger(source.number) && isNullableString(source.title);
		case "generated":
			return source.number === null && isNullableString(source.title);
		case "repository":
			return source.number === null && source.title === null;
	}
}

function isJobRequest(value: unknown, expectedKind: JobKind): value is JobRequest {
	const request = asRecord(value);
	if (!request) return false;
	if (request.kind !== expectedKind) return false;
	if (!isOneOf<JobOrigin>(JOB_ORIGIN_SET, request.origin)) return false;
	if (typeof request.actor !== "string" || request.actor.length === 0) return false;
	if (typeof request.receivedAt !== "number" || !Number.isFinite(request.receivedAt)) {
		return false;
	}
	if (!isTriggerContext(request.trigger)) return false;
	if (!isJobSource(request.source)) return false;

	switch (expectedKind) {
		case "work":
			return (
				(request.source.type === "issue" ||
					request.source.type === "pull_request" ||
					request.source.type === "generated") &&
				isOneOf<WorkTarget>(WORK_TARGET_SET, request.target) &&
				typeof request.instructions === "string"
			);
		case "review":
			return (
				request.source.type === "pull_request" &&
				typeof request.auto === "boolean" &&
				isNullableString(request.headSha) &&
				isNullableString(request.focus)
			);
		case "control":
			return (
				isOneOf<ControlAction>(CONTROL_ACTION_SET, request.action) &&
				isNullableString(request.message)
			);
		case "intent":
			return (
				(request.source.type === "issue" || request.source.type === "pull_request") &&
				typeof request.text === "string" &&
				(request.threadBody === undefined || isNullableString(request.threadBody))
			);
	}
}

export function isAdmissionPlan(value: unknown): value is AdmissionPlan {
	const plan = asRecord(value);
	if (!plan) return false;
	if (!isInteger(plan.installationId)) return false;
	if (!isRepositoryName(plan.repo)) return false;
	if (!isOneOf<JobKind>(JOB_KIND_SET, plan.jobKind)) return false;
	if (typeof plan.idempotencyKey !== "string" || plan.idempotencyKey.length === 0) {
		return false;
	}
	if (!isInteger(plan.maxAttempts) || plan.maxAttempts <= 0) return false;
	if (typeof plan.chained !== "boolean") return false;
	return isJobRequest(plan.request, plan.jobKind);
}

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
export function repoServed(servedRepos: readonly string[], repo: string): boolean {
	if (servedRepos.length === 0) return true;
	return servesRepo(servedRepos, repo);
}

/**
 * Checks whether an actor is allowed to trigger a webhook admission, returning
 * the exact ignore reason or `null` when allowed.
 */
export function actorIgnoreReason(
	allowedActors: readonly string[],
	login: string,
	options: {
		userType?: string | null;
		allowExplicitBot?: boolean;
	} = {},
): string | null {
	if (isBot(login, options.userType ?? null)) {
		if (options.allowExplicitBot && isExplicitlyAllowed(allowedActors, login)) {
			return null;
		}
		return "bot author";
	}
	if (!actorAllowed(allowedActors, login)) {
		return "actor not allowed";
	}
	return null;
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

export function isOwnBot(login: string, appSlug: string): boolean {
	return login.toLowerCase() === `${appSlug.toLowerCase()}[bot]`;
}

function isBot(login: string, type: string | null): boolean {
	return type === "Bot" || login.toLowerCase().endsWith("[bot]");
}

function resolveServedRepository(
	payload: Record<string, unknown>,
	servedRepos: readonly string[],
): { ok: true; repo: RepositoryWebhook } | { ok: false; plan: WebhookPlan } {
	const repo = resolveRepository(payload);
	if (!repo) return { ok: false, plan: { kind: "ignore", reason: "missing installation" } };
	if (!repoServed(servedRepos, repo.repo)) {
		return { ok: false, plan: { kind: "ignore", reason: "repo not served" } };
	}
	return { ok: true, repo };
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
	appSlug: string,
	now: number,
	allowedActors: readonly string[],
	servedRepos: readonly string[],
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
	if (asString(payload.action) !== "created") {
		return { kind: "ignore", reason: "action" };
	}
	const resolved = resolveServedRepository(payload, servedRepos);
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
	const actorReason = actorIgnoreReason(allowedActors, login, { userType });
	if (actorReason) {
		return { kind: "ignore", reason: actorReason };
	}
	const command = parseMentionCommand(body, appSlug);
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
			now,
		}),
	};
}

function handleIssueComment(
	payload: Record<string, unknown>,
	appSlug: string,
	now: number,
	allowedActors: readonly string[],
	servedRepos: readonly string[],
): WebhookPlan {
	return planCommentWebhook(payload, appSlug, now, allowedActors, servedRepos, {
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

function handleReviewComment(
	payload: Record<string, unknown>,
	appSlug: string,
	now: number,
	allowedActors: readonly string[],
	servedRepos: readonly string[],
): WebhookPlan {
	return planCommentWebhook(payload, appSlug, now, allowedActors, servedRepos, {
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
	const resolved = resolveServedRepository(payload, servedRepos);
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
	if (isOwnBot(login, appSlug)) {
		return { kind: "ignore", reason: "own pull request" };
	}
	// External bots only trigger automatic reviews when explicitly named in
	// PIG_ALLOWED_ACTORS; an empty allowlist never admits bot-authored PRs.
	const actorReason = actorIgnoreReason(allowedActors, login, {
		userType,
		allowExplicitBot: true,
	});
	if (actorReason) {
		return { kind: "ignore", reason: actorReason };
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
