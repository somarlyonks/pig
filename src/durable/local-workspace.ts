import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { headCommit, prepareRepository, repositoryUrl, withGitAskpass } from "../git.ts";
import { RepoWorkspace } from "./repo-workspace.ts";
import type {
	Checkout,
	CheckoutRequest,
	JobWorkspace,
	WorkspaceCreateOptions,
} from "./workspace.ts";

interface CheckoutMarker {
	attempt: number;
	ref: string;
	localBranch: string | null;
	baseSha: string;
}

function readCheckoutMarker(workspaceDir: string): CheckoutMarker | null {
	try {
		const parsed = JSON.parse(
			readFileSync(join(workspaceDir, "checkout.json"), "utf8"),
		) as CheckoutMarker;
		if (
			typeof parsed.attempt === "number" &&
			typeof parsed.ref === "string" &&
			typeof parsed.baseSha === "string" &&
			(parsed.localBranch === null || typeof parsed.localBranch === "string")
		) {
			return parsed;
		}
	} catch {
		// Missing or invalid marker: prepare a fresh checkout.
	}
	return null;
}

export interface LocalWorkspaceOptions extends WorkspaceCreateOptions {
	remoteUrlForRepo?: (repo: string) => string;
}

/**
 * A job checkout on this host: the shared commit/revert/push rules from
 * `RepoWorkspace`, plus the workspace lifecycle (one reusable checkout per
 * attempt, refreshed when the attempt or the requested ref changes).
 */
export class LocalJobWorkspace extends RepoWorkspace implements JobWorkspace {
	readonly id: string;
	private readonly attempt: number;
	private readonly workspaceDir: string;

	constructor(options: LocalWorkspaceOptions) {
		const fullName = options.input.repo;
		const id = String(options.taskId);
		const workspaceDir = join(options.config.workspaceRoot, id);
		const remoteUrl =
			options.remoteUrlForRepo?.(fullName) ?? repositoryUrl(fullName);
		super({
			repoDir: join(workspaceDir, "repo"),
			fullName,
			remoteUrl,
			signal: options.signal,
			getGitToken: options.getGitToken,
		});
		this.id = id;
		this.attempt = options.attempt;
		this.workspaceDir = workspaceDir;
	}

	async prepareCheckout(request: CheckoutRequest): Promise<Checkout> {
		const marker = readCheckoutMarker(this.workspaceDir);
		const localBranch = request.localBranch ?? null;
		const reusable =
			marker !== null &&
			marker.attempt === this.attempt &&
			marker.ref === request.ref &&
			marker.localBranch === localBranch &&
			existsSync(join(this.repoDir, ".git"));
		if (reusable) {
			return { repoDir: this.repoDir, baseSha: marker.baseSha };
		}

		await rm(this.repoDir, { recursive: true, force: true });
		mkdirSync(this.workspaceDir, { recursive: true });
		await withGitAskpass(async (askpassPath) => {
			await prepareRepository({
				dir: this.repoDir,
				fullName: this.fullName,
				ref: request.ref,
				...(localBranch !== null ? { localBranch } : {}),
				detached: request.detached ?? false,
				depth: request.depth ?? 30,
				auth: { token: await this.getGitToken(), askpassPath },
				signal: this.signal,
				remoteUrl: this.remoteUrl,
			});
		});
		const baseSha = await headCommit(this.repoDir, this.signal);
		writeFileSync(
			join(this.workspaceDir, "checkout.json"),
			JSON.stringify(
				{
					attempt: this.attempt,
					ref: request.ref,
					localBranch,
					baseSha,
				} satisfies CheckoutMarker,
				null,
				2,
			),
			"utf8",
		);
		return { repoDir: this.repoDir, baseSha };
	}

	async initConversation(_tx: Tx, _conversationId: ConversationId): Promise<void> {
		// Local tools use the conversation cwd; no extra conversation state is needed.
	}

	async cleanup(): Promise<void> {
		await rm(this.workspaceDir, { recursive: true, force: true });
	}
}

export function createLocalWorkspace(options: LocalWorkspaceOptions): JobWorkspace {
	return new LocalJobWorkspace(options);
}
