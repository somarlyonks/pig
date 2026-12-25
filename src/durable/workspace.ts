import type { ConversationId, TaskId, Tx } from "@earendil-works/pi-durable";
import type { AppConfig } from "../config.ts";
import type { WorkArtifactWorkspace } from "../jobs/work-artifact.ts";
import type { JobTaskInput } from "./task-types.ts";

export interface CheckoutRequest {
	ref: string;
	localBranch?: string | null;
	detached?: boolean;
	depth?: number;
}

export interface Checkout {
	repoDir: string;
	baseSha: string;
}

/**
 * A job checkout: the publishable-change operations every host shares (see
 * `WorkArtifactWorkspace`), plus the checkout lifecycle only an in-process host
 * needs.
 */
export interface JobWorkspace extends WorkArtifactWorkspace {
	readonly id: string;
	prepareCheckout(request: CheckoutRequest): Promise<Checkout>;
	writeFile(path: string, content: string | Uint8Array): Promise<void>;
	initConversation(tx: Tx, conversationId: ConversationId): Promise<void>;
	cleanup(): Promise<void>;
}

export interface WorkspaceCreateOptions {
	config: AppConfig;
	input: JobTaskInput;
	taskId: TaskId;
	attempt: number;
	signal: AbortSignal;
	getGitToken(): Promise<string>;
}

export type WorkspaceFactory = (
	options: WorkspaceCreateOptions,
) => JobWorkspace | Promise<JobWorkspace>;
