import { defineExtension, hook, ToolTask, type Extension } from "@earendil-works/pi-durable";
import {
	createBashTool,
	createEditTool,
	createReadTool,
	createWriteTool,
} from "@earendil-works/pi-durable/tools";

export { buildShellEnvironment } from "../shell-env.ts";
import { buildShellEnvironment } from "../shell-env.ts";
import { createWebTools, type WebToolsOptions } from "./web-tools.ts";

const shellEnvironment = buildShellEnvironment();

const bash = createBashTool({
	prepare: (execution) => {
		execution.inheritEnv = false;
		execution.env = { ...shellEnvironment };
	},
});

export function createWorkTools(webTools?: WebToolsOptions | null): Extension {
	return defineExtension({
		name: "pig.work-tools",
		tools: [
			createReadTool(),
			createWriteTool(),
			createEditTool(),
			bash,
			...(webTools ? createWebTools(webTools) : []),
		],
	});
}

export const WorkTools = createWorkTools();

export function normalizeToolPath(path: string): string {
	return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function isAllowedReviewWritePath(path: string): boolean {
	const normalized = normalizeToolPath(path);
	if (normalized === "" || normalized.startsWith("/") || normalized.includes("\0")) {
		return false;
	}
	const segments = normalized.split("/");
	if (segments.some((segment) => segment === ".." || segment === "" || segment === ".")) {
		return false;
	}
	return normalized === ".pig/review.json";
}

export const reviewWriteGuard = hook(ToolTask, {
	beforeTool: (call) => {
		if (call.name !== "write") {
			return undefined;
		}
		const path = call.arguments["path"];
		if (typeof path !== "string" || !isAllowedReviewWritePath(path)) {
			return {
				block: "Review jobs may only write .pig/review.json.",
			};
		}
		return undefined;
	},
});

export function createReviewTools(webTools?: WebToolsOptions | null): Extension {
	return defineExtension({
		name: "pig.review-tools",
		tools: [
			createReadTool(),
			createWriteTool(),
			...(webTools ? createWebTools(webTools) : []),
		],
		hooks: [reviewWriteGuard],
	});
}

export const ReviewTools = createReviewTools();

