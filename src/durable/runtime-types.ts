import type { Harness, SessionEnd } from "@earendil-works/pi-durable";
import type { AppConfig } from "../config.ts";
import type { JobDetail, JobSummary } from "../jobs/read-model.ts";
import type { DispatchPlanInput } from "../dispatch/plan.ts";
import type { PlannedWebhookInput, WebhookInput, WebhookResult } from "./admission.ts";

export interface PigApp {
	config: AppConfig;
	harness: Harness;
	admit(input: WebhookInput): Promise<WebhookResult>;
	admitPlanned(input: PlannedWebhookInput): Promise<WebhookResult>;
	dispatch(input: DispatchPlanInput): Promise<WebhookResult>;
	listJobs(repo: string, limit: number): Promise<JobSummary[]>;
	getJob(id: string, repo?: string): Promise<JobDetail | null>;
	getJobByCommandKey(idempotencyKey: string): Promise<JobDetail | null>;
	activeJobs(): Promise<number>;
	closed: Promise<SessionEnd>;
	shutdown(): Promise<void>;
}
