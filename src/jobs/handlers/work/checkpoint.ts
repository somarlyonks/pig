import { asRecord } from "../../../json.ts";
import type { WorkTarget } from "../../types.ts";

export interface WorkCheckpoint {
	status: "no_changes" | "pushed";
	target: WorkTarget;
	branch: string;
	anchorNumber?: number;
	baseRef?: string;
	baseSha?: string;
	prBase?: string;
	commitSha?: string;
	title?: string;
	body?: string;
	summary?: string;
	revertedWorkflows?: string[];
	prNumber?: number;
	prUrl?: string;
}

const STRING_FIELDS = [
	"baseRef",
	"baseSha",
	"prBase",
	"commitSha",
	"title",
	"body",
	"summary",
	"prUrl",
] as const;

const NUMBER_FIELDS = ["anchorNumber", "prNumber"] as const;

function isWorkCheckpointStatus(value: unknown): value is WorkCheckpoint["status"] {
	return value === "no_changes" || value === "pushed";
}

function parseWorkTarget(value: unknown): WorkTarget {
	return value === "new" || value === "head" || value === "patch" ? value : "new";
}

function copyStringFields(record: Record<string, unknown>, target: WorkCheckpoint): void {
	for (const key of STRING_FIELDS) {
		const value = record[key];
		if (typeof value === "string") {
			target[key] = value;
		}
	}
}

function copyNumberFields(record: Record<string, unknown>, target: WorkCheckpoint): void {
	for (const key of NUMBER_FIELDS) {
		const value = record[key];
		if (typeof value === "number") {
			target[key] = value;
		}
	}
}

function copyStringArrayField(record: Record<string, unknown>, target: WorkCheckpoint): void {
	if (Array.isArray(record.revertedWorkflows)) {
		target.revertedWorkflows = record.revertedWorkflows.filter(
			(item): item is string => typeof item === "string",
		);
	}
}

export function anchorNumberFrom(value: unknown): number | null {
	const record = asRecord(value);
	return typeof record?.anchorNumber === "number" ? record.anchorNumber : null;
}

export function checkpointFrom(value: unknown): WorkCheckpoint | null {
	const record = asRecord(value);
	if (!record || !isWorkCheckpointStatus(record.status) || typeof record.branch !== "string") {
		return null;
	}
	const checkpoint: WorkCheckpoint = {
		status: record.status,
		target: parseWorkTarget(record.target),
		branch: record.branch,
	};
	copyStringFields(record, checkpoint);
	copyNumberFields(record, checkpoint);
	copyStringArrayField(record, checkpoint);
	return checkpoint;
}
