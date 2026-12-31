import type { TaskId, Tx } from "@earendil-works/pi-durable";
import { repoKey } from "../repositories.ts";
import { RepoDoc } from "./docs.ts";

export type RepoChainAttachment =
	| {
			readonly waited: false;
			readonly previousTaskId: number | null;
			readonly taskId: number;
	  }
	| {
			readonly waited: true;
			readonly previousTaskId: TaskId;
			readonly taskId: number;
	  };

/**
 * Atomically reads `RepoDoc.tailTaskId` under `repoKey(repo)` and advances the
 * chain tail to the task ID (either already known or created via `allocateTaskId`).
 * When `checkPredecessor` is true, also checks whether the predecessor task is
 * still non-terminal and returns a typed wait result.
 */
export async function attachRepoChain(
	tx: Tx,
	repo: string,
	allocateTaskId:
		| TaskId
		| number
		| ((previousTaskId: number | null) => Promise<number> | number),
	options?: { checkPredecessor?: boolean },
): Promise<RepoChainAttachment> {
	const repoDoc = await tx.doc(RepoDoc, repoKey(repo), null);
	const previousTaskId = repoDoc.tailTaskId;
	const taskId =
		typeof allocateTaskId === "function"
			? await allocateTaskId(previousTaskId)
			: Number(allocateTaskId);
	repoDoc.tailTaskId = taskId;

	if (
		options?.checkPredecessor &&
		previousTaskId !== null &&
		previousTaskId !== taskId
	) {
		const previous = await tx.task(previousTaskId as TaskId);
		if (previous && previous.state.status !== "terminal") {
			return { waited: true, previousTaskId: previousTaskId as TaskId, taskId };
		}
	}
	return { waited: false, previousTaskId, taskId };
}
