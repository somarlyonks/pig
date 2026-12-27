import {
	AgentDoc,
	defineExtension,
	defineTool,
	hook,
	ToolTask,
	type Extension,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
	createBashTool,
	createEditTool,
	createReadTool,
	createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { isPathInsideCheckout, isSafeReviewWriteTarget } from "../checkout-path.ts";
import { errorMessage } from "../error-text.ts";

export { buildShellEnvironment } from "../shell-env.ts";
import { buildShellEnvironment } from "../shell-env.ts";
import { findRepositoryFiles, grepRepository } from "../search.ts";
import { createSecretMaskingHook, type SecretMasker } from "../secrets.ts";
import { createWebTools, type WebToolsOptions } from "./web-tools.ts";

const shellEnvironment = buildShellEnvironment();

const grepSchema = {
	type: "object",
	properties: {
		pattern: { type: "string", description: "Regular expression or literal pattern to search for." },
		path: { type: "string", description: "Optional directory or file path relative to the checkout." },
		glob: { type: "string", description: "Optional glob filter such as '*.ts' or 'src/**'." },
		ignoreCase: { type: "boolean", description: "Case-insensitive search when true." },
		literal: { type: "boolean", description: "Treat pattern as a fixed string instead of regex." },
		limit: { type: "number", description: "Maximum number of matching lines (1-200, default 100)." },
	},
	required: ["pattern"],
	additionalProperties: false,
} as const;

const findSchema = {
	type: "object",
	properties: {
		pattern: { type: "string", description: "Optional filename/path glob filter such as '*.ts'." },
		path: { type: "string", description: "Optional directory relative to the checkout." },
		limit: { type: "number", description: "Maximum number of files to return (1-200, default 150)." },
	},
	additionalProperties: false,
} as const;

function textResult(text: string, isError = false) {
	return {
		output: [{ type: "text" as const, text }],
		...(isError ? { isError: true } : {}),
	};
}

export function wrapCheckoutBoundedTool<T extends ToolRegistration>(tool: T): T {
	return defineTool({
		...tool,
		execute: async (args, api, context) => {
			const agent = await api.agent(context);
			const cwd = agent.cwd;
			const candidate =
				typeof (args as Record<string, unknown>)["path"] === "string"
					? String((args as Record<string, unknown>)["path"])
					: "";
			if (!cwd || !isPathInsideCheckout(cwd, candidate)) {
				return textResult(
					`Access denied: path "${candidate}" resolves outside the checkout.`,
					true,
				);
			}
			return tool.execute(args as never, api as never, context);
		},
	}) as T;
}

function wrapStreamingMask<T extends ToolRegistration>(tool: T, masker?: SecretMasker | null): T {
	if (!masker) return tool;
	return defineTool({
		...tool,
		execute: async (args, api, context) => {
			const stream = masker.stream();
			const decoder = new TextDecoder();
			const output: typeof api.output = (chunk, skipped) => {
				const decoded = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
				const safe = stream.write(decoded);
				if (safe !== "" || skipped !== undefined) {
					api.output(safe, skipped);
				}
			};
			const flush = (final: boolean) => {
				if (final) {
					const decodedTail = decoder.decode();
					if (decodedTail !== "") {
						const safe = stream.write(decodedTail);
						if (safe !== "") api.output(safe);
					}
				}
				const rest = stream.flush();
				if (rest !== "") api.output(rest);
			};
			const wrappedApi = new Proxy(api, {
				get(target, property) {
					if (property === "output") return output;
					if (property === "retainedOutput") {
						return () => {
							flush(false);
							return target.retainedOutput();
						};
					}
					const value: unknown = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			try {
				return await tool.execute(args, wrappedApi, context);
			} finally {
				flush(true);
			}
		},
	}) as T;
}

export function createGrepTool(): ToolRegistration {
	return defineTool({
		name: "grep",
		description:
			"Search text inside the repository checkout (respects .gitignore, skips .git). Read-only and bounded.",
		parameters: grepSchema,
		replay: "safe",
		execute: async (args, api, context) => {
			const input = args as {
				pattern: string;
				path?: string;
				glob?: string;
				ignoreCase?: boolean;
				literal?: boolean;
				limit?: number;
			};
			const agent = await api.agent(context);
			const cwd = agent.cwd;
			if (!cwd) return textResult("No working directory is configured for grep.", true);
			try {
				const result = await grepRepository(cwd, input);
				if (result.matches === 0) return textResult("(no matches)");
				const suffix = result.truncated ? "\n…(results truncated)" : "";
				return textResult(`${result.output}${suffix}`);
			} catch (error) {
				return textResult(errorMessage(error), true);
			}
		},
	});
}

export function createFindTool(): ToolRegistration {
	return defineTool({
		name: "find",
		description:
			"Find files in the repository checkout by optional glob pattern (respects .gitignore, skips .git). Read-only and bounded.",
		parameters: findSchema,
		replay: "safe",
		execute: async (args, api, context) => {
			const input = args as { pattern?: string; path?: string; limit?: number };
			const agent = await api.agent(context);
			const cwd = agent.cwd;
			if (!cwd) return textResult("No working directory is configured for find.", true);
			try {
				const result = await findRepositoryFiles(cwd, input);
				if (result.files.length === 0) return textResult("(no files matched)");
				const suffix = result.truncated ? "\n…(results truncated)" : "";
				return textResult(`${result.files.join("\n")}${suffix}`);
			} catch (error) {
				return textResult(errorMessage(error), true);
			}
		},
	});
}

export interface LocalToolsOptions {
	webTools?: WebToolsOptions | null;
	secrets?: SecretMasker | null;
}

function normalizeOptions(
	input?: WebToolsOptions | LocalToolsOptions | null,
): LocalToolsOptions {
	if (!input) return {};
	if ("apiKey" in input || "exaApiKey" in input) return { webTools: input };
	return input;
}

export function createWorkTools(
	options?: WebToolsOptions | LocalToolsOptions | null,
): Extension {
	const { webTools, secrets } = normalizeOptions(options);
	const bash = wrapStreamingMask(
		createBashTool({
			prepare: (execution) => {
				execution.inheritEnv = false;
				execution.env = { ...shellEnvironment };
			},
		}),
		secrets,
	);
	return defineExtension({
		name: "pig.work-tools",
		tools: [
			wrapCheckoutBoundedTool(createReadTool()),
			createGrepTool(),
			createFindTool(),
			wrapCheckoutBoundedTool(createWriteTool()),
			wrapCheckoutBoundedTool(createEditTool()),
			bash,
			...(webTools ? createWebTools(webTools) : []),
		],
		...(secrets ? { hooks: [createSecretMaskingHook(secrets)] } : {}),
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
	beforeTool: async (call, api, context) => {
		if (call.name !== "write") {
			return undefined;
		}
		const path = call.arguments["path"];
		if (typeof path !== "string" || !isAllowedReviewWritePath(path)) {
			return {
				block: "Review jobs may only write .pig/review.json.",
			};
		}
		const agent = await api.snapshot(AgentDoc, api.conversationId, context);
		const cwd = agent?.cwd;
		if (!cwd || !isSafeReviewWriteTarget(cwd, path)) {
			return {
				block: "Review jobs may only write .pig/review.json inside the checkout without symlinks.",
			};
		}
		return undefined;
	},
});

export function createReviewTools(
	options?: WebToolsOptions | LocalToolsOptions | null,
): Extension {
	const { webTools, secrets } = normalizeOptions(options);
	return defineExtension({
		name: "pig.review-tools",
		tools: [
			wrapCheckoutBoundedTool(createReadTool()),
			createGrepTool(),
			createFindTool(),
			wrapCheckoutBoundedTool(createWriteTool()),
			...(webTools ? createWebTools(webTools) : []),
		],
		hooks: secrets ? [reviewWriteGuard, createSecretMaskingHook(secrets)] : [reviewWriteGuard],
	});
}

export const ReviewTools = createReviewTools();
