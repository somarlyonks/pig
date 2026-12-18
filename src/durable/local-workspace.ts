import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { headCommit, prepareRepository, repositoryUrl, withGitAskpass } from "../git.ts";
import { RepoWorkspace } from "./repo-workspace.ts";
import type {
	Checkout,
	CheckoutRequest,
	CommitOptions,
	JobWorkspace,
	PushOptions,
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

export class LocalJobWorkspace implements JobWorkspace {
	readonly id: string;
	private readonly fullName: string;
	private readonly attempt: number;
	private readonly checkout: RepoWorkspace;
	private readonly signal: AbortSignal;
	private readonly getGitToken: () => Promise<string>;
	private readonly remoteUrl: string;
	private readonly workspaceDir: string;
	private readonly repoDir: string;

	constructor(options: LocalWorkspaceOptions) {
		this.fullName = options.input.repo;
		this.id = String(options.taskId);
		this.attempt = options.attempt;
		this.signal = options.signal;
		this.getGitToken = options.getGitToken;
		this.remoteUrl =
			options.remoteUrlForRepo?.(options.input.repo) ??
			repositoryUrl(options.input.repo);
		this.workspaceDir = join(options.config.workspaceRoot, this.id);
		this.repoDir = join(this.workspaceDir, "repo");
		// One implementation of commit/revert/push, shared with the runner, so the
		// work rules cannot drift between the two checkouts.
		this.checkout = new RepoWorkspace({
			repoDir: this.repoDir,
			fullName: this.fullName,
			remoteUrl: this.remoteUrl,
			signal: this.signal,
			getGitToken: this.getGitToken,
		});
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

		rmSync(this.repoDir, { recursive: true, force: true });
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

	headCommit(): Promise<string> {
		return this.checkout.headCommit();
	}

	resetSoftTo(sha: string): Promise<void> {
		return this.checkout.resetSoftTo(sha);
	}

	writeFile(path: string, content: string | Uint8Array): Promise<void> {
		return this.checkout.writeFile(path, content);
	}

	readTextFile(path: string): Promise<string | null> {
		return this.checkout.readTextFile(path);
	}

	removePath(path: string): Promise<void> {
		return this.checkout.removePath(path);
	}

	listChangedPaths(): Promise<string[]> {
		return this.checkout.listChangedPaths();
	}

	revertWorkflowChanges(paths: string[]): Promise<{ reverted: string[] }> {
		return this.checkout.revertWorkflowChanges(paths);
	}

	commitAll(options: CommitOptions): Promise<string | null> {
		return this.checkout.commitAll(options);
	}

	pushBranch(options: PushOptions): Promise<void> {
		return this.checkout.pushBranch(options);
	}

	resetConfig(): Promise<void> {
		return this.checkout.resetConfig();
	}

	async initConversation(_tx: Tx, _conversationId: ConversationId): Promise<void> {
		// Local tools use the conversation cwd; no extra conversation state is needed.
	}

	async cleanup(): Promise<void> {
		rmSync(this.workspaceDir, { recursive: true, force: true });
	}
}

export function createLocalWorkspace(options: LocalWorkspaceOptions): JobWorkspace {
	return new LocalJobWorkspace(options);
}
