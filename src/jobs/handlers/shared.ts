import { PermanentJobError } from "../errors.ts";

export type SettledResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: unknown };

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

export interface PullRequestState {
	state: string;
	merged?: boolean | null | undefined;
}

export function isPullRequestClosedOrMerged(pullRequest: PullRequestState): boolean {
	return pullRequest.state !== "open" || Boolean(pullRequest.merged);
}

export function assertPullRequestOpen(
	pullRequest: PullRequestState,
	message = "This pull request is closed or merged.",
): void {
	if (isPullRequestClosedOrMerged(pullRequest)) {
		throw new PermanentJobError(message);
	}
}
