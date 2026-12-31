import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";

export interface RunnerBriefIndexDocValue {
	[key: string]: JsonValue;
	entries: Record<string, number>;
}

export const RunnerBriefIndexDoc = defineDoc<RunnerBriefIndexDocValue>({
	kind: "pig.runner-brief-index",
	version: 1,
	scope: "session",
	initial: () => ({
		entries: {},
	}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

export interface RunnerReviewGitDocValue {
	[key: string]: JsonValue;
	mirrorDir: string;
	baseSha: string;
	headSha: string;
}

export const RunnerReviewGitDoc = defineDoc<RunnerReviewGitDocValue>({
	kind: "pig.runner-review-git",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({
		mirrorDir: "",
		baseSha: "",
		headSha: "",
	}),
	checkpointWhen: () => false,
});

export interface RunnerReviewSubmissionDocValue {
	[key: string]: JsonValue;
	review: JsonValue | null;
}

export const RunnerReviewSubmissionDoc = defineDoc<RunnerReviewSubmissionDocValue>({
	kind: "pig.runner-review-submission",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({
		review: null,
	}),
	checkpointWhen: () => false,
});

export interface RunnerBriefDocValue {
	[key: string]: JsonValue;
	briefId: string;
	kind: string;
	status: "pending" | "completed";
	conversationId: number | null;
	result: JsonValue | null;
	updatedAt: number;
}

export const RunnerBriefDoc = defineDocFamily<RunnerBriefDocValue, null>({
	kind: "pig.runner-brief",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({
		briefId: "",
		kind: "",
		status: "pending",
		conversationId: null,
		result: null,
		updatedAt: 0,
	}),
	checkpointWhen: () => false,
});
