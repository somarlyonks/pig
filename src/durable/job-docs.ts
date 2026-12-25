import type { Context } from "@earendil-works/chord/context";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import { JobDoc, emptyJobDoc, type JobDocValue } from "./docs.ts";

export { emptyJobDoc };

export function jobKey(taskId: TaskId): string {
	return String(taskId);
}

export async function readJobDoc(
	harness: Harness,
	taskId: TaskId,
	context: Context,
): Promise<JobDocValue> {
	const value = await harness.snapshot(JobDoc, jobKey(taskId), context);
	return value ? { ...emptyJobDoc(), ...value } : emptyJobDoc();
}
