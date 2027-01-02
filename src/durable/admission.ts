import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Task } from "@earendil-works/pi-durable";
import type { Logger } from "../logger.ts";
import {
	dispatchIdempotencyKey,
	isValidDispatchKey,
	planDispatch,
	type DispatchPlanInput,
} from "../dispatch/plan.ts";
import type { AdmissionPlan } from "../jobs/admission.ts";
import { actorIgnoreReason, isOwnBot, repoServed } from "../jobs/policy.ts";
import { repoKey } from "../repositories.ts";
import { planWebhook } from "../webhooks/plan.ts";
import { CommandDoc, DeliveryDoc, JobDoc, RepoJobIndexDoc } from "./docs.ts";
import { upsertRepoJobIndex } from "./job-docs.ts";
import { attachRepoChain } from "./repo-chain.ts";
import { jobScheduleForRequest, type JobSchedulePolicy } from "./schedule.ts";
import type { JobTaskInput } from "./task-types.ts";

export interface WebhookInput {
	event: string;
	deliveryId: string;
	payload: unknown;
}

export interface PlannedWebhookInput {
	event: string;
	deliveryId: string;
	admission: AdmissionPlan;
}

export interface DispatchInput extends DispatchPlanInput {
	installationId: number;
}

export interface LazyDispatchInput extends DispatchPlanInput {
	resolveInstallationId: (repo: string) => Promise<number | null>;
}

export interface WebhookResult {
	status: number;
	body: Record<string, unknown>;
}

export type AdmissionDecision = AdmissionPlan | { kind: "ignore"; reason: string };

export interface AdmissionDeps<S extends { phase: string }, R> {
	harness: Harness;
	rootId: ConversationId;
	appSlug: string;
	logger: Logger;
	task: Task<JobTaskInput, S, R, object>;
	filterAdmission?: (admission: AdmissionPlan) => AdmissionDecision;
	/** Called when a verified webhook supplies a repository installation ID. */
	onInstallationResolved?: (repo: string, installationId: number) => void;
	/** When non-empty, PiG acts only for these GitHub logins. */
	allowedActors?: readonly string[];
	/** When non-empty, PiG serves only these repositories. */
	servedRepos?: readonly string[];
	schedulePolicy?: JobSchedulePolicy;
}

interface AdmissionOutcome {
	duplicate: boolean;
	taskId: number | null;
	expired: boolean;
}

export function admissionNotice(
	admission: AdmissionPlan,
	message: string,
): AdmissionPlan {
	const base = admission.request;
	return {
		installationId: admission.installationId,
		repo: admission.repo,
		jobKind: "control",
		request: {
			kind: "control",
			action: "notice",
			message,
			origin: base.origin,
			actor: base.actor,
			source: base.source,
			trigger: base.trigger,
			receivedAt: base.receivedAt,
		},
		idempotencyKey: `${admission.idempotencyKey}:unsupported`,
		maxAttempts: 1,
		chained: false,
	};
}

export function isIgnoredDecision(
	decision: AdmissionDecision,
): decision is { kind: "ignore"; reason: string } {
	return (decision as { kind?: string }).kind === "ignore";
}

function deliveryKey(deliveryId: string): string {
	return `d:${deliveryId}`;
}

function dispatchDeliveryKey(dispatchKey: string): string {
	return `w:${dispatchKey}`;
}

export function commandDocKey(idempotencyKey: string): string {
	return `c:${idempotencyKey}`;
}

async function commitAdmission<S extends { phase: string }, R>(
	deps: AdmissionDeps<S, R>,
	options: {
		deliveryDocKey: string;
		admission: AdmissionPlan;
		expiresAt: number | null;
		now: number;
	},
): Promise<AdmissionOutcome> {
	const admission = options.admission;
	return deps.harness.commit(async (tx) => {
		const delivery = await tx.doc(DeliveryDoc, options.deliveryDocKey, null);
		if (delivery.processed) {
			return { duplicate: true, taskId: delivery.taskId, expired: false };
		}
		const command = await tx.doc(CommandDoc, commandDocKey(admission.idempotencyKey), null);
		let taskId = command.taskId;
		if (taskId === 0) {
			if (options.expiresAt !== null && options.now > options.expiresAt) {
				return { duplicate: false, taskId: null, expired: true };
			}
			// The key is folded here rather than trusting the plan: everything a job
			// derives from its repository — the chain document, the task record, the
			// brief id, the checkout name — hangs off this one value, and folding on
			// read is only for records written before the key was canonical.
			const repo = repoKey(admission.repo);
			const jobIndex = await tx.doc(RepoJobIndexDoc, repo, null);
			let markJobIndexInitialized = false;
			if (!jobIndex.initialized) {
				const existing = await tx.scanTasks(
					{ kind: deps.task.definition.name, order: "descending" },
					1,
				);
				markJobIndexInitialized = existing.items.length === 0;
			}
			const schedule = admission.chained
				? jobScheduleForRequest(admission.request, {
						idempotencyKey: admission.idempotencyKey,
						...(deps.schedulePolicy ? { policy: deps.schedulePolicy } : {}),
					})
				: null;
			const createAdmissionTask = (predecessors: number[]): Promise<number> => {
				const previousTaskId = predecessors[0] ?? null;
				const taskInput: JobTaskInput = {
					installationId: admission.installationId,
					repo,
					request: admission.request,
					idempotencyKey: admission.idempotencyKey,
					maxAttempts: admission.maxAttempts,
					previousTaskId,
					...(predecessors.length > 1 ? { previousTaskIds: predecessors } : {}),
					createdAt: admission.request.receivedAt,
				};
				return tx.createTask(deps.task, taskInput, {
					ownership: { kind: "conversation" },
					conversationId: deps.rootId,
				});
			};
			taskId = schedule
				? (await attachRepoChain(tx, repo, schedule.lanes, createAdmissionTask)).taskId
				: await createAdmissionTask([]);
			command.taskId = taskId;
			command.at = options.now;
			const jobDoc = await tx.doc(JobDoc, String(taskId), null);
			jobDoc.status = "queued";
			jobDoc.updatedAt = options.now;
			await upsertRepoJobIndex(
				tx,
				repo,
				{
					id: String(taskId),
					kind: admission.request.kind,
					origin: admission.request.origin,
					status: "queued",
					attempts: 1,
					maxAttempts: admission.maxAttempts,
					createdAt: admission.request.receivedAt,
					summary: "",
					error: null,
				},
				{ markInitialized: markJobIndexInitialized },
			);
		}
		delivery.processed = true;
		delivery.at = options.now;
		delivery.taskId = taskId;
		return { duplicate: false, taskId, expired: false };
	}, BACKGROUND_CONTEXT);
}

async function recordIgnoredDelivery<S extends { phase: string }, R>(
	deps: AdmissionDeps<S, R>,
	deliveryDocKey: string,
	now: number,
): Promise<{ duplicate: boolean }> {
	return deps.harness.commit(async (tx) => {
		const delivery = await tx.doc(DeliveryDoc, deliveryDocKey, null);
		if (delivery.processed) {
			return { duplicate: true };
		}
		delivery.processed = true;
		delivery.at = now;
		return { duplicate: false };
	}, BACKGROUND_CONTEXT);
}

function accepted(duplicate: boolean, taskId: number | null): Record<string, unknown> {
	return {
		ok: true,
		jobId: taskId === null ? null : String(taskId),
		...(duplicate ? { duplicate: true } : {}),
	};
}

async function finalizeWebhookDecision<S extends { phase: string }, R>(
	deps: AdmissionDeps<S, R>,
	options: {
		event: string;
		deliveryId: string;
		decision: AdmissionDecision;
		now: number;
	},
): Promise<WebhookResult> {
	const { event, deliveryId, decision, now } = options;
	if (isIgnoredDecision(decision)) {
		deps.logger.info("Webhook admitted", {
			event,
			deliveryId,
			taskId: null,
			ignored: decision.reason,
			duplicate: false,
		});
		return {
			status: 202,
			body: { ...accepted(false, null), ignored: decision.reason },
		};
	}

	const outcome = await commitAdmission(deps, {
		deliveryDocKey: deliveryKey(deliveryId),
		admission: decision,
		expiresAt: null,
		now,
	});

	deps.logger.info("Webhook admitted", {
		event,
		deliveryId,
		taskId: outcome.taskId,
		ignored: null,
		duplicate: outcome.duplicate,
	});

	return {
		status: 202,
		body: accepted(outcome.duplicate, outcome.taskId),
	};
}

export async function admitPlannedWebhook<S extends { phase: string }, R>(
	deps: AdmissionDeps<S, R>,
	input: PlannedWebhookInput,
): Promise<WebhookResult> {
	const now = Date.now();
	const allowedActors = deps.allowedActors ?? [];
	const servedRepos = deps.servedRepos ?? [];
	let decision: AdmissionDecision;
	if (!repoServed(servedRepos, input.admission.repo)) {
		decision = { kind: "ignore", reason: "repo not served" };
	} else {
		deps.onInstallationResolved?.(input.admission.repo, input.admission.installationId);
		const isAutoReview =
			input.admission.request.kind === "review" && input.admission.request.auto;
		const actorReason =
			isAutoReview && isOwnBot(input.admission.request.actor, deps.appSlug)
				? "own pull request"
				: actorIgnoreReason(allowedActors, input.admission.request.actor, {
						allowExplicitBot: isAutoReview,
					});
		if (actorReason) {
			decision = { kind: "ignore", reason: actorReason };
		} else {
			decision = deps.filterAdmission
				? deps.filterAdmission(input.admission)
				: input.admission;
		}
	}
	return finalizeWebhookDecision(deps, {
		event: input.event,
		deliveryId: input.deliveryId,
		decision,
		now,
	});
}

export async function admitWebhook<S extends { phase: string }, R>(
	deps: AdmissionDeps<S, R>,
	input: WebhookInput,
): Promise<WebhookResult> {
	const now = Date.now();
	const plan = planWebhook(
		input.event,
		input.payload,
		deps.appSlug,
		now,
		deps.allowedActors ?? [],
		deps.servedRepos ?? [],
	);

	if (plan.kind === "admit") {
		deps.onInstallationResolved?.(plan.admission.repo, plan.admission.installationId);
	}

	const decision: AdmissionDecision =
		plan.kind === "ignore"
			? plan
			: deps.filterAdmission
				? deps.filterAdmission(plan.admission)
				: plan.admission;

	return finalizeWebhookDecision(deps, {
		event: input.event,
		deliveryId: input.deliveryId,
		decision,
		now,
	});
}

export async function admitDispatch<S extends { phase: string }, R>(
	deps: AdmissionDeps<S, R>,
	input: DispatchInput | LazyDispatchInput,
): Promise<WebhookResult> {
	if (!isValidDispatchKey(input.dispatchKey)) {
		return { status: 400, body: { error: "dispatchKey is required and must be stable" } };
	}
	if (input.notAfter !== null && !Number.isFinite(input.notAfter)) {
		return { status: 400, body: { error: "notAfter must be a timestamp" } };
	}

	const initialInstallationId = "installationId" in input ? input.installationId : 0;
	const planned = planDispatch(input, initialInstallationId);
	if (planned.kind === "reject") {
		return { status: planned.status, body: { error: planned.error } };
	}

	const decision = deps.filterAdmission
		? deps.filterAdmission(planned.admission)
		: planned.admission;
	const key = dispatchDeliveryKey(input.dispatchKey);

	if (isIgnoredDecision(decision)) {
		const ignoredOutcome = await recordIgnoredDelivery(deps, key, input.receivedAt);
		deps.logger.info("Dispatch admitted", {
			capability: input.capability,
			dispatchKey: input.dispatchKey,
			taskId: null,
			ignored: decision.reason,
			duplicate: ignoredOutcome.duplicate,
		});
		return {
			status: 202,
			body: {
				...accepted(ignoredOutcome.duplicate, null),
				ignored: decision.reason,
			},
		};
	}

	// Pre-check DeliveryDoc and CommandDoc outside any write transaction so
	// duplicates and expired new dispatches return locally without calling GitHub.
	const existingDelivery = await deps.harness.snapshot(DeliveryDoc, key, BACKGROUND_CONTEXT);
	if (existingDelivery?.processed) {
		deps.logger.info("Dispatch admitted", {
			capability: input.capability,
			dispatchKey: input.dispatchKey,
			taskId: existingDelivery.taskId,
			ignored: null,
			duplicate: true,
		});
		return {
			status: 202,
			body: accepted(true, existingDelivery.taskId),
		};
	}

	const existingCommand = await deps.harness.snapshot(
		CommandDoc,
		commandDocKey(decision.idempotencyKey),
		BACKGROUND_CONTEXT,
	);
	let admission = decision;
	if (!existingCommand || existingCommand.taskId === 0) {
		if (input.notAfter !== null && input.receivedAt > input.notAfter) {
			deps.logger.info("Dispatch rejected as expired", {
				dispatchKey: input.dispatchKey,
			});
			return {
				status: 410,
				body: { error: "dispatch expired", dispatchKey: input.dispatchKey },
			};
		}
		if ("resolveInstallationId" in input) {
			const installationId = await input.resolveInstallationId(decision.repo);
			if (installationId === null) {
				return {
					status: 404,
					body: { error: "PiG is not installed on this repository" },
				};
			}
			admission = { ...decision, installationId };
		}
	}

	const outcome = await commitAdmission(deps, {
		deliveryDocKey: key,
		admission,
		expiresAt: input.notAfter,
		now: input.receivedAt,
	});

	if (outcome.expired) {
		deps.logger.info("Dispatch rejected as expired", {
			dispatchKey: input.dispatchKey,
		});
		return {
			status: 410,
			body: { error: "dispatch expired", dispatchKey: input.dispatchKey },
		};
	}

	deps.logger.info("Dispatch admitted", {
		capability: input.capability,
		dispatchKey: input.dispatchKey,
		taskId: outcome.taskId,
		ignored: null,
		duplicate: outcome.duplicate,
	});

	return {
		status: 202,
		body: accepted(outcome.duplicate, outcome.taskId),
	};
}

export { dispatchIdempotencyKey };
