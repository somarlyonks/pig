import {
	CONTROL_ACTIONS,
	JOB_KINDS,
	JOB_ORIGINS,
	SOURCE_TYPES,
	WORK_TARGETS,
	type ControlAction,
	type JobKind,
	type JobOrigin,
	type JobRequest,
	type JobSource,
	type ReviewCommentContext,
	type SourceType,
	type TriggerContext,
	type WorkTarget,
} from "./types.ts";
import { asRecord } from "../json.ts";
import { isRepositoryName } from "../repositories.ts";

export interface AdmissionPlan {
	installationId: number;
	repo: string;
	jobKind: JobKind;
	request: JobRequest;
	idempotencyKey: string;
	maxAttempts: number;
	chained: boolean;
}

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

function isPositiveInteger(value: unknown): value is number {
	return isInteger(value) && value > 0;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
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

function hasValidJobRequestBase(
	request: Record<string, unknown>,
	expectedKind: JobKind,
): boolean {
	if (request.kind !== expectedKind) return false;
	if (!isOneOf<JobOrigin>(JOB_ORIGIN_SET, request.origin)) return false;
	if (!isNonEmptyString(request.actor)) return false;
	if (typeof request.receivedAt !== "number" || !Number.isFinite(request.receivedAt)) {
		return false;
	}
	return isTriggerContext(request.trigger);
}

export function isWorkJobRequest(request: Record<string, unknown>, source: JobSource): boolean {
	const validSource =
		source.type === "issue" || source.type === "pull_request" || source.type === "generated";
	return (
		validSource &&
		isOneOf<WorkTarget>(WORK_TARGET_SET, request.target) &&
		typeof request.instructions === "string"
	);
}

export function isReviewJobRequest(request: Record<string, unknown>, source: JobSource): boolean {
	return (
		source.type === "pull_request" &&
		typeof request.auto === "boolean" &&
		isNullableString(request.headSha) &&
		isNullableString(request.focus)
	);
}

export function isControlJobRequest(request: Record<string, unknown>): boolean {
	return (
		isOneOf<ControlAction>(CONTROL_ACTION_SET, request.action) &&
		isNullableString(request.message)
	);
}

export function isIntentJobRequest(request: Record<string, unknown>, source: JobSource): boolean {
	const validSource = source.type === "issue" || source.type === "pull_request";
	return (
		validSource &&
		typeof request.text === "string" &&
		(request.threadBody === undefined || isNullableString(request.threadBody))
	);
}

export function isJobRequest(value: unknown, expectedKind: JobKind): value is JobRequest {
	const request = asRecord(value);
	if (!request || !hasValidJobRequestBase(request, expectedKind)) return false;
	if (!isJobSource(request.source)) return false;

	switch (expectedKind) {
		case "work":
			return isWorkJobRequest(request, request.source);
		case "review":
			return isReviewJobRequest(request, request.source);
		case "control":
			return isControlJobRequest(request);
		case "intent":
			return isIntentJobRequest(request, request.source);
	}
}

export function isAdmissionPlan(value: unknown): value is AdmissionPlan {
	const plan = asRecord(value);
	if (!plan) return false;
	if (!isInteger(plan.installationId)) return false;
	if (!isRepositoryName(plan.repo)) return false;
	if (!isOneOf<JobKind>(JOB_KIND_SET, plan.jobKind)) return false;
	if (!isNonEmptyString(plan.idempotencyKey)) return false;
	if (!isPositiveInteger(plan.maxAttempts)) return false;
	if (typeof plan.chained !== "boolean") return false;
	return isJobRequest(plan.request, plan.jobKind);
}
