import type { GitHubClient } from "../github/app.ts";
import { PermanentJobError } from "./errors.ts";

export type SettledResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: unknown };

/**
 * Invokes an async function and captures both synchronous throws and rejected
 * promises into a settled result so concurrent calls can finish cleanly without
 * unhandled rejections.
 */
export function settleCall<T>(fn: () => Promise<T>): Promise<SettledResult<T>> {
	try {
		return fn().then(
			(value): SettledResult<T> => ({ ok: true, value }),
			(error: unknown): SettledResult<T> => ({ ok: false, error }),
		);
	} catch (error) {
		return Promise.resolve({ ok: false, error });
	}
}

export async function unwrapSettled<T>(promise: Promise<SettledResult<T>>): Promise<T> {
	const settled = await promise;
	if (!settled.ok) throw settled.error;
	return settled.value;
}

export const EMPTY_PULL_REQUEST_DIFF_MESSAGE =
	"GitHub returned an empty diff for this pull request.";

export async function fetchPullRequestDiff(
	octokit: GitHubClient,
	repo: { owner: string; name: string },
	pullNumber: number,
	options?: {
		onEmpty?: (message: string) => Error;
	},
): Promise<string> {
	const response = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
		owner: repo.owner,
		repo: repo.name,
		pull_number: pullNumber,
		headers: { accept: "application/vnd.github.diff" },
	});
	const diff = typeof response.data === "string" ? response.data : "";
	if (!diff) {
		throw options?.onEmpty
			? options.onEmpty(EMPTY_PULL_REQUEST_DIFF_MESSAGE)
			: new Error(EMPTY_PULL_REQUEST_DIFF_MESSAGE);
	}
	return diff;
}

export interface PullRequestOpenState {
	state: string;
	merged?: boolean | null;
}

export function isPullRequestOpen(pullRequest: PullRequestOpenState): boolean {
	return pullRequest.state === "open" && !pullRequest.merged;
}

export function assertPullRequestOpen(
	pullRequest: PullRequestOpenState,
	message = "This pull request is closed or merged.",
): void {
	if (!isPullRequestOpen(pullRequest)) {
		throw new PermanentJobError(message);
	}
}
