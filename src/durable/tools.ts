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
	err,
	FileError,
	type ExecutionEnv,
	type WatchTarget,
} from "@earendil-works/pi-durable/env";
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

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function normalizePiDurableToolPath(path: string): string {
	const normalized = path.replace(UNICODE_SPACES, " ");
	return normalized.startsWith("@") ? normalized.slice(1) : normalized;
}

function checkoutDeniedError(targetPath: string): FileError {
	return new FileError(
		"permission_denied",
		`Access denied: path "${targetPath}" resolves outside the checkout.`,
		targetPath,
	);
}

const SINGLE_PATH_ENV_METHODS = new Set<PropertyKey>([
	"readTextFile",
	"openTextLineReader",
	"readTextLines",
	"readBinaryFile",
	"openBinaryReader",
	"writeFile",
	"appendFile",
	"truncateFile",
	"flushFile",
	"flushDir",
	"fileInfo",
	"listDir",
	"listFiles",
	"openDirReader",
	"exists",
	"createDir",
	"remove",
]);

const RESOLVING_PATH_ENV_METHODS = new Set<PropertyKey>(["absolutePath", "canonicalPath"]);

function createCheckoutBoundedEnv(env: ExecutionEnv, cwd: string): ExecutionEnv {
	return new Proxy(env, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") {
				return value;
			}
			const bound = value.bind(target) as (...args: unknown[]) => Promise<unknown>;

			if (SINGLE_PATH_ENV_METHODS.has(property)) {
				return async (targetPath: unknown, ...rest: unknown[]) => {
					if (typeof targetPath !== "string" || !(await isPathInsideCheckout(cwd, targetPath))) {
						return err(checkoutDeniedError(String(targetPath ?? "")));
					}
					return bound(targetPath, ...rest);
				};
			}

			if (RESOLVING_PATH_ENV_METHODS.has(property)) {
				return async (targetPath: unknown, ...rest: unknown[]) => {
					if (typeof targetPath !== "string" || !(await isPathInsideCheckout(cwd, targetPath))) {
						return err(checkoutDeniedError(String(targetPath ?? "")));
					}
					const result = (await bound(targetPath, ...rest)) as {
						ok: boolean;
						value?: unknown;
					};
					if (
						result.ok &&
						(typeof result.value !== "string" || !(await isPathInsideCheckout(cwd, result.value)))
					) {
						return err(checkoutDeniedError(String(result.value ?? targetPath)));
					}
					return result;
				};
			}

			if (property === "renameFile") {
				return async (sourcePath: unknown, destinationPath: unknown, ...rest: unknown[]) => {
					if (typeof sourcePath !== "string" || !(await isPathInsideCheckout(cwd, sourcePath))) {
						return err(checkoutDeniedError(String(sourcePath ?? "")));
					}
					if (
						typeof destinationPath !== "string" ||
						!(await isPathInsideCheckout(cwd, destinationPath))
					) {
						return err(checkoutDeniedError(String(destinationPath ?? "")));
					}
					return bound(sourcePath, destinationPath, ...rest);
				};
			}

			if (property === "watch") {
				return async (targets: unknown, ...rest: unknown[]) => {
					if (!Array.isArray(targets)) {
						return err(checkoutDeniedError(""));
					}
					for (const item of targets as readonly WatchTarget[]) {
						const targetPath = item?.path;
						if (typeof targetPath !== "string" || !(await isPathInsideCheckout(cwd, targetPath))) {
							return err(checkoutDeniedError(String(targetPath ?? "")));
						}
					}
					return bound(targets, ...rest);
				};
			}

			return bound;
		},
	});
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
			const normalized = normalizePiDurableToolPath(candidate);
			if (
				!cwd ||
				!(await isPathInsideCheckout(cwd, candidate)) ||
				(normalized !== candidate && !(await isPathInsideCheckout(cwd, normalized)))
			) {
				return textResult(
					`Access denied: path "${candidate}" resolves outside the checkout.`,
					true,
				);
			}
			const rawEnv = api.env;
			const boundedEnv = rawEnv ? createCheckoutBoundedEnv(rawEnv, cwd) : rawEnv;
			const wrappedApi = new Proxy(api, {
				get(target, property) {
					if (property === "env") return boundedEnv;
					const value: unknown = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			try {
				return await tool.execute(args as never, wrappedApi as never, context);
			} catch (error) {
				if (error instanceof FileError && error.code === "permission_denied") {
					return textResult(error.message, true);
				}
				if (
					error instanceof Error &&
					error.cause instanceof FileError &&
					error.cause.code === "permission_denied"
				) {
					return textResult(error.cause.message, true);
				}
				throw error;
			}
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
	if (path.includes("\\") || path.includes("\0")) {
		return false;
	}
	const normalized = normalizeToolPath(path);
	if (normalized === "" || normalized.startsWith("/")) {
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
		if (!cwd || !(await isSafeReviewWriteTarget(cwd, path))) {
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
