export const JOB_KINDS = ["review", "work", "control", "intent"] as const;
export type JobKind = (typeof JOB_KINDS)[number];
/** Where a command came from. Only the reply channel and audit trail differ. */
export const JOB_ORIGINS = ["github", "console"] as const;
export type JobOrigin = (typeof JOB_ORIGINS)[number];

export const SOURCE_TYPES = ["issue", "pull_request", "generated", "repository"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export interface ReviewCommentContext {
	id: number;
	path: string;
	line: number | null;
	body: string;
}

export interface TriggerContext {
	commentId: number | null;
	commentBody: string | null;
	commentAuthor: string | null;
	reviewComment: ReviewCommentContext | null;
}

export interface IssueAnchor {
	type: "issue";
	number: number;
	title: string | null;
}

export interface PullRequestAnchor {
	type: "pull_request";
	number: number;
	title: string | null;
}

/** An anchor PiG creates itself before working. */
export interface GeneratedAnchor {
	type: "generated";
	number: null;
	title: string | null;
}

/** Repository-scoped commands that need no GitHub object. */
export interface RepositoryAnchor {
	type: "repository";
	number: null;
	title: null;
}

export type JobSource = IssueAnchor | PullRequestAnchor | GeneratedAnchor | RepositoryAnchor;
export type WorkSource = IssueAnchor | PullRequestAnchor | GeneratedAnchor;
export type ReviewSource = PullRequestAnchor;

/**
 * Where PiG writes. The command chooses it; the agent never does.
 *
 * - `new`: a PiG-owned branch from the default branch and a new pull request.
 * - `head`: the anchor pull request's own head branch.
 * - `patch`: a PiG-owned branch above the anchor pull request's head commit.
 */
export const WORK_TARGETS = ["new", "head", "patch"] as const;
export type WorkTarget = (typeof WORK_TARGETS)[number];

export const CONTROL_ACTIONS = ["help", "cancel", "notice"] as const;
export type ControlAction = (typeof CONTROL_ACTIONS)[number];

interface JobRequestBase {
	origin: JobOrigin;
	actor: string;
	trigger: TriggerContext;
	receivedAt: number;
}

export interface ReviewJobRequest extends JobRequestBase {
	kind: "review";
	source: ReviewSource;
	auto: boolean;
	headSha: string | null;
	focus: string | null;
}

export interface WorkJobRequest extends JobRequestBase {
	kind: "work";
	source: WorkSource;
	target: WorkTarget;
	instructions: string;
}

export interface ControlJobRequest extends JobRequestBase {
	kind: "control";
	source: JobSource;
	action: ControlAction;
	message: string | null;
}

/** A mention whose intent has not been resolved yet. Only a comment creates one. */
export interface IntentJobRequest extends JobRequestBase {
	kind: "intent";
	source: IssueAnchor | PullRequestAnchor;
	text: string;
	/** Optional excerpt of the issue or pull request body for intent routing. */
	threadBody?: string | null;
}

export type JobRequest =
	| ReviewJobRequest
	| WorkJobRequest
	| ControlJobRequest
	| IntentJobRequest;
