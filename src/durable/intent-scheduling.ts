import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import type { AppConfig } from "../config.ts";
import type { JobRequest } from "../jobs/types.ts";
import type { Logger } from "../logger.ts";
import type { RepoConfig } from "../repo-config.ts";
import type { CodingHostAdapter } from "./coding-host.ts";
import { JobDoc, type JobDocValue } from "./docs.ts";
import { resolveIntentForJob } from "./intent-step.ts";
import { jobKey, resolvedJobKind } from "./job-docs.ts";
import {
	applyJobDocUpdate,
	clearPredecessors,
	commitJobUpdate,
	type SchedulingDeps,
} from "./job-scheduling.ts";
import { acquireConcurrencySlot, acquireOrParkInPool } from "./pool-scheduling.ts";
import { attachRepoChain } from "./repo-chain.ts";
import {
	jobScheduleForRequest,
	type JobSchedule,
	type JobSchedulePolicy,
} from "./schedule.ts";
import type { JobRuntime, JobTask, JobTaskCheckpoint } from "./task-types.ts";

export interface IntentSchedulingDeps {
	config: AppConfig;
	models: Models;
	logger: Logger;
	decisionFetch?: typeof globalThis.fetch;
}

async function persistResolvedIntent(
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	resolvedIntent: JsonValue,
	policy: JobSchedulePolicy,
): Promise<void> {
	await commitJobUpdate(task, runtime, context, {
		doc: (doc) => {
			doc.resolvedIntent = resolvedIntent;
		},
		index: (doc) => ({ kind: resolvedJobKind(task.input, doc.resolvedIntent) }),
		policy,
	});
}

export async function attachIntentToRepoChain(
	deps: SchedulingDeps,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	schedule: JobSchedule,
	resolvedNow: JsonValue | null,
): Promise<boolean> {
	let waited = false;
	await runtime.commit(async (tx, current) => {
		// The chain tail is keyed by the repository, so an intent recorded
		// under an older spelling of the name has to attach to the same lane
		// as jobs admitted after the key became canonical.
		const attachment = await attachRepoChain(tx, task.input.repo, schedule.lanes, task.id, {
			checkPredecessor: true,
		});
		const doc = await tx.doc(JobDoc, jobKey(task.id), null);
		if (resolvedNow !== null) {
			doc.resolvedIntent = resolvedNow;
		}
		const now = runtime.now();
		const nextCheckpoint: JobTaskCheckpoint = {
			...clearPredecessors(current.state.checkpoint),
			chained: true,
		};

		if (attachment.waited) {
			waited = true;
			await applyJobDocUpdate({
				tx,
				task,
				now,
				doc,
				mutate: (jobDoc) => {
					jobDoc.status = "queued";
				},
				index: (jobDoc) => ({
					kind: resolvedJobKind(task.input, jobDoc.resolvedIntent),
					status: "waiting",
				}),
			});
			return {
				status: "waiting",
				on: [...attachment.previousTaskIds],
				policy: "allSettled",
				checkpoint: nextCheckpoint,
			};
		}

		if (schedule.pool) {
			const outcome = await acquireOrParkInPool({
				tx,
				runtime,
				task,
				repoDoc: attachment.repoDoc,
				doc,
				pool: schedule.pool,
				policy: deps.config,
				baseCheckpoint: nextCheckpoint,
				markRunning: false,
			});
			waited = !outcome.acquired;
			return outcome.transition;
		}

		await applyJobDocUpdate({
			tx,
			task,
			now,
			doc,
			touchUpdatedAt: true,
			index: (jobDoc) => ({ kind: resolvedJobKind(task.input, jobDoc.resolvedIntent) }),
		});
		return {
			status: "running",
			checkpoint: nextCheckpoint,
		};
	}, context);
	return waited;
}

export async function resolveIntentAndChain(
	deps: IntentSchedulingDeps,
	host: CodingHostAdapter,
	task: JobTask,
	runtime: JobRuntime,
	context: Context,
	authorized: { repoConfig: RepoConfig },
	jobDoc: JobDocValue,
): Promise<{ request: JobRequest; waited: boolean }> {
	const requested = task.input.request;
	if (requested.kind !== "intent") {
		return { request: requested, waited: false };
	}
	const resolution = await resolveIntentForJob({
		models: deps.models,
		logger: deps.logger,
		repoConfig: authorized.repoConfig,
		fallbackModel: deps.config.model ?? null,
		fallbackThinking: deps.config.thinking ?? null,
		decisionModel: deps.config.decisionModel,
		modelGateway: deps.config.modelGateway,
		...(deps.decisionFetch ? { decisionFetch: deps.decisionFetch } : {}),
		signal: runtime.signal,
		appSlug: deps.config.appSlug,
		repo: task.input.repo,
		request: requested,
		checkpoint: jobDoc.resolvedIntent,
		now: () => runtime.now(),
	});
	const request = resolution.request;
	const resolvedNow = resolution.resolved
		? (resolution.resolved as unknown as JsonValue)
		: null;
	if ((request.kind === "work" || request.kind === "review") && host.canRunCoding()) {
		const schedule = jobScheduleForRequest(request, {
			idempotencyKey: task.input.idempotencyKey,
			policy: deps.config,
		});
		if (schedule && !task.state.checkpoint.chained) {
			const waited = await attachIntentToRepoChain(
				deps,
				task,
				runtime,
				context,
				schedule,
				resolvedNow,
			);
			return { request, waited };
		}
		if (schedule?.pool) {
			const acquired = await acquireConcurrencySlot(
				deps,
				task,
				runtime,
				context,
				schedule.pool,
				{ resolvedIntent: resolvedNow },
			);
			return { request, waited: !acquired };
		}
	}
	if (resolvedNow !== null) {
		await persistResolvedIntent(task, runtime, context, resolvedNow, deps.config);
	}
	return { request, waited: false };
}
