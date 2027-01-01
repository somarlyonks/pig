import type { Logger } from "../logger.ts";
import { describeError, sleepWithSignal, type SleepFn } from "./repo-socket.ts";

export interface RepoListReconciliation {
	serving: string[];
	added: string[];
	removed: string[];
	partial: boolean;
}

/**
 * Reconciles the currently served repository set against the Worker's latest
 * response. A partial response (`complete === false`) may only add repositories
 * and never shrinks the tracked `serving` set, so a subsequent complete response
 * can still detach repositories that disappeared.
 */
export function reconcileRepoList(
	current: readonly string[],
	wanted: readonly string[],
	complete = true,
): RepoListReconciliation {
	const partial = !complete;
	const added = wanted.filter((repo) => !current.includes(repo));
	const removed = partial ? [] : current.filter((repo) => !wanted.includes(repo));
	const serving = partial ? [...new Set([...current, ...wanted])] : [...wanted];
	return { serving, added, removed, partial };
}

interface PoolEntry {
	controller: AbortController;
	done: Promise<void>;
}

export interface RepoSocketPoolOptions {
	runRepo: (repo: string, signal: AbortSignal) => Promise<void>;
	logger: Logger;
}

export class RepoSocketPool {
	private readonly attached = new Map<string, PoolEntry>();
	private readonly settling = new Set<Promise<void>>();
	private readonly runRepo: (repo: string, signal: AbortSignal) => Promise<void>;
	private readonly logger: Logger;

	constructor(options: RepoSocketPoolOptions) {
		this.runRepo = options.runRepo;
		this.logger = options.logger;
	}

	get size(): number {
		return this.attached.size;
	}

	has(repo: string): boolean {
		return this.attached.has(repo);
	}

	attach(repo: string): void {
		if (this.attached.has(repo)) return;
		const controller = new AbortController();
		const entry: PoolEntry = {
			controller,
			done: Promise.resolve(),
		};
		// A repository can leave the served list and come back while its previous
		// socket is still settling an in-flight brief, so the owner of an entry is
		// the only one allowed to retire it: unlinking by name would drop the entry
		// that replaced it and leave that socket untracked and unclosable.
		entry.done = this.runRepo(repo, controller.signal)
			.catch((error) => {
				// Nothing awaits `done` until a detach or the session end, and an
				// unhandled rejection would take the process down instead of naming the
				// repository that cannot be served.
				this.logger.error("Runner stopped serving a repository", {
					repo,
					error: describeError(error),
				});
			})
			.finally(() => {
				if (this.attached.get(repo) === entry) this.attached.delete(repo);
			});
		this.attached.set(repo, entry);
	}

	detach(repo: string, reason: "list" | "shutdown"): void {
		const entry = this.attached.get(repo);
		if (!entry) return;
		// Forget it immediately: a repository that comes back on the next read must
		// attach a fresh socket instead of waiting for the old loop to unwind.
		this.attached.delete(repo);
		entry.controller.abort();
		const settled = entry.done.catch(() => undefined);
		this.settling.add(settled);
		void settled.finally(() => this.settling.delete(settled));
		if (reason === "list") {
			this.logger.info("Runner stops serving a repository", { repo });
		}
	}

	abortAll(): void {
		for (const entry of this.attached.values()) entry.controller.abort();
	}

	detachAll(reason: "list" | "shutdown"): void {
		for (const repo of [...this.attached.keys()]) this.detach(repo, reason);
	}

	async settle(): Promise<void> {
		while (this.attached.size > 0 || this.settling.size > 0) {
			await Promise.allSettled([
				...[...this.attached.values()].map((entry) => entry.done),
				...this.settling,
			]);
		}
	}
}

export interface DynamicRepoLoopOptions {
	listRepos: () => Promise<{ repos: string[]; complete?: boolean }>;
	pool: RepoSocketPool;
	signal: AbortSignal;
	logger: Logger;
	refreshIntervalMs: number;
	emptyListRetryMs: number;
	sleep?: SleepFn;
}

export async function runDynamicRepoLoop(options: DynamicRepoLoopOptions): Promise<void> {
	let serving: string[] = [];
	let readOnce = false;
	while (!options.signal.aborted) {
		try {
			const answer = await options.listRepos();
			const reconciled = reconcileRepoList(serving, answer.repos, answer.complete !== false);
			if (reconciled.partial) {
				options.logger.warn("Serving the repositories from a partial list", {
					repos: answer.repos.length,
				});
			}
			for (const repo of answer.repos) options.pool.attach(repo);
			for (const repo of reconciled.removed) options.pool.detach(repo, "list");
			if (!readOnce || reconciled.added.length > 0 || reconciled.removed.length > 0) {
				options.logger.info("Runner serves repositories", {
					repos: answer.repos.length,
					added: reconciled.added,
					removed: reconciled.removed,
				});
			}
			serving = reconciled.serving;
			readOnce = true;
		} catch (caught) {
			if (!options.signal.aborted) {
				options.logger.warn("Could not read the served repository list", {
					error: describeError(caught),
					serving: serving.length,
				});
			}
		}
		if (options.signal.aborted) break;
		const waitMs = serving.length === 0 ? options.emptyListRetryMs : options.refreshIntervalMs;
		await sleepWithSignal(waitMs, options.signal, options.sleep);
	}
	options.pool.detachAll("shutdown");
	await options.pool.settle();
}
