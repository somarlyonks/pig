import type { TaskId, Tx } from "@earendil-works/pi-durable";
import { repoKey } from "../repositories.ts";
import { RepoDoc, type RepoDocValue } from "./docs.ts";
import { getLanePredecessors, setLaneTails } from "./schedule.ts";

export type RepoChainAttachment =
	| {
			readonly waited: false;
			readonly previousTaskId: number | null;
			readonly previousTaskIds: readonly number[];
			readonly taskId: number;
			readonly repoDoc: RepoDocValue;
	  }
	| {
			readonly waited: true;
			readonly previousTaskId: TaskId;
			readonly previousTaskIds: readonly TaskId[];
			readonly taskId: number;
			readonly repoDoc: RepoDocValue;
	  };

/**
 * Atomically reads the lane predecessors from `RepoDoc` under `repoKey(repo)`
 * and advances those lane tails to the task ID (either already known or created
 * via `allocateTaskId`). When `checkPredecessor` is true, also checks whether
 * any predecessor task is still non-terminal and returns a typed wait result.
 */
export async function attachRepoChain(
	tx: Tx,
	repo: string,
	lanes: readonly string[],
	allocateTaskId:
		| TaskId
		| number
		| ((predecessors: number[]) => Promise<number> | number),
	options?: { checkPredecessor?: boolean },
): Promise<RepoChainAttachment> {
	const repoDoc = await tx.doc(RepoDoc, repoKey(repo), null);
	const excludeTaskId =
		typeof allocateTaskId === "function" ? undefined : Number(allocateTaskId);
	const predecessors = getLanePredecessors(repoDoc, lanes, excludeTaskId);
	const taskId =
		typeof allocateTaskId === "function"
			? await allocateTaskId(predecessors)
			: Number(allocateTaskId);
	setLaneTails(repoDoc, lanes, taskId);

	if (options?.checkPredecessor && predecessors.length > 0) {
		const livePredecessors: TaskId[] = [];
		for (const predId of predecessors) {
			if (predId === taskId) continue;
			const previous = await tx.task(predId as TaskId);
			if (previous && previous.state.status !== "terminal") {
				livePredecessors.push(predId as TaskId);
			}
		}
		if (livePredecessors.length > 0) {
			return {
				waited: true,
				previousTaskId: livePredecessors[0]!,
				previousTaskIds: livePredecessors,
				taskId,
				repoDoc,
			};
		}
	}
	return {
		waited: false,
		previousTaskId: predecessors[0] ?? null,
		previousTaskIds: predecessors,
		taskId,
		repoDoc,
	};
}
