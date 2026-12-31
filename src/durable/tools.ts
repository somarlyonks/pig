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

export function textResult(text: string, isError = false) {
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
	const denyIfOutside = async (candidate: unknown, fallback?: unknown) =>
		typeof candidate === "string" && (await isPathInsideCheckout(cwd, candidate))
			? null
			: err(checkoutDeniedError(String(candidate ?? fallback ?? "")));

	return new Proxy(env, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") {
				return value;
			}
			const bound = value.bind(target) as (...args: unknown[]) => Promise<unknown>;

			if (SINGLE_PATH_ENV_METHODS.has(property)) {
				return async (targetPath: unknown, ...rest: unknown[]) =>
					(await denyIfOutside(targetPath)) ?? bound(targetPath, ...rest);
			}

			if (RESOLVING_PATH_ENV_METHODS.has(property)) {
				return async (targetPath: unknown, ...rest: unknown[]) => {
					const denied = await denyIfOutside(targetPath);
					if (denied) return denied;
					const result = (await bound(targetPath, ...rest)) as {
						ok: boolean;
						value?: unknown;
					};
					if (result.ok) {
						const resolvedDenied = await denyIfOutside(result.value, targetPath);
						if (resolvedDenied) return resolvedDenied;
					}
					return result;
				};
			}

			if (property === "renameFile") {
				return async (sourcePath: unknown, destinationPath: unknown, ...rest: unknown[]) =>
					(await denyIfOutside(sourcePath)) ??
					(await denyIfOutside(destinationPath)) ??
					bound(sourcePath, destinationPath, ...rest);
			}

			if (property === "watch") {
				return async (targets: unknown, ...rest: unknown[]) => {
					if (!Array.isArray(targets)) {
						return err(checkoutDeniedError(""));
					}
					for (const item of targets as readonly WatchTarget[]) {
						const denied = await denyIfOutside(item?.path);
						if (denied) return denied;
					}
					return bound(targets, ...rest);
				};
			}

			return bound;
		},
	});
}

function proxyWithOverrides<T extends object>(
	target: T,
	overrides: Partial<Record<PropertyKey, unknown>>,
): T {
	return new Proxy(target, {
		get(obj, property) {
			if (Object.hasOwn(overrides, property)) return overrides[property];
			const value: unknown = Reflect.get(obj, property, obj);
			return typeof value === "function" ? value.bind(obj) : value;
		},
	});
}

function permissionDeniedError(error: unknown): FileError | null {
	if (error instanceof FileError && error.code === "permission_denied") return error;
	if (
		error instanceof Error &&
		error.cause instanceof FileError &&
		error.cause.code === "permission_denied"
	) {
		return error.cause;
	}
	return null;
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
			const boundedEnv = api.env ? createCheckoutBoundedEnv(api.env, cwd) : api.env;
			const wrappedApi = proxyWithOverrides(api, { env: boundedEnv });
			try {
				return await tool.execute(args as never, wrappedApi as never, context);
			} catch (error) {
				const denied = permissionDeniedError(error);
				if (denied) return textResult(denied.message, true);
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
			const wrappedApi = proxyWithOverrides(api, {
				output,
				retainedOutput: () => {
					flush(false);
					return api.retainedOutput();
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

function createRepoSearchTool<TArgs>(options: {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	emptyText: string;
	run: (cwd: string, args: TArgs) => Promise<{ text: string; empty: boolean; truncated: boolean }>;
}): ToolRegistration {
	return defineTool({
		name: options.name,
		description: options.description,
		parameters: options.parameters,
		replay: "safe",
		execute: async (args, api, context) => {
			const { cwd } = await api.agent(context);
			if (!cwd) return textResult(`No working directory is configured for ${options.name}.`, true);
			try {
				const result = await options.run(cwd, args as TArgs);
				if (result.empty) return textResult(options.emptyText);
				return textResult(`${result.text}${result.truncated ? "\n…(results truncated)" : ""}`);
			} catch (error) {
				return textResult(errorMessage(error), true);
			}
		},
	});
}

export function createGrepTool(): ToolRegistration {
	return createRepoSearchTool<{
		pattern: string;
		path?: string;
		glob?: string;
		ignoreCase?: boolean;
		literal?: boolean;
		limit?: number;
	}>({
		name: "grep",
		description:
			"Search text inside the repository checkout (respects .gitignore, skips .git). Read-only and bounded.",
		parameters: grepSchema,
		emptyText: "(no matches)",
		run: async (cwd, input) => {
			const result = await grepRepository(cwd, input);
			return { text: result.output, empty: result.matches === 0, truncated: result.truncated };
		},
	});
}

export function createFindTool(): ToolRegistration {
	return createRepoSearchTool<{ pattern?: string; path?: string; limit?: number }>({
		name: "find",
		description:
			"Find files in the repository checkout by optional glob pattern (respects .gitignore, skips .git). Read-only and bounded.",
		parameters: findSchema,
		emptyText: "(no files matched)",
		run: async (cwd, input) => {
			const result = await findRepositoryFiles(cwd, input);
			return {
				text: result.files.join("\n"),
				empty: result.files.length === 0,
				truncated: result.truncated,
			};
		},
	});
}

export interface LocalToolsOptions {
	webTools?: WebToolsOptions | null;
	secrets?: SecretMasker | null;
	/** Optional replacement bash tool (e.g. microVM sandbox bash); skips host bash wrapping. */
	bash?: ToolRegistration;
	/** Optional extension name override (defaults to `"pig.work-tools"`). */
	name?: string;
}

export interface ReviewToolsOptions extends LocalToolsOptions {
	/** Additional review tools appended to the base review toolset (e.g. git_diff, submit_review, sandbox bash). */
	extraTools?: readonly ToolRegistration[];
	/** Include checkout-bounded host `write` tool and `reviewWriteGuard` (default `true`; set `false` for read-only sandboxes). */
	allowWrite?: boolean;
}

function normalizeOptions<T extends LocalToolsOptions>(
	input?: WebToolsOptions | T | null,
): T {
	if (!input) return {} as T;
	if ("apiKey" in input || "exaApiKey" in input) return { webTools: input } as T;
	return input;
}

export function createWorkTools(
	options?: WebToolsOptions | LocalToolsOptions | null,
): Extension {
	const { webTools, secrets, bash: customBash, name } = normalizeOptions(options);
	const bash =
		customBash ??
		wrapStreamingMask(
			createBashTool({
				prepare: (execution) => {
					execution.inheritEnv = false;
					execution.env = { ...shellEnvironment };
				},
			}),
			secrets,
		);
	return defineExtension({
		name: name ?? "pig.work-tools",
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

export function isAllowedReviewWritePath(path: string): boolean {
	return path === ".pig/review.json" || path === "./.pig/review.json";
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
	options?: WebToolsOptions | ReviewToolsOptions | null,
): Extension {
	const {
		webTools,
		secrets,
		name,
		extraTools = [],
		allowWrite = true,
	} = normalizeOptions<ReviewToolsOptions>(options);
	const hooks = [
		...(allowWrite ? [reviewWriteGuard] : []),
		...(secrets ? [createSecretMaskingHook(secrets)] : []),
	];
	return defineExtension({
		name: name ?? "pig.review-tools",
		tools: [
			wrapCheckoutBoundedTool(createReadTool()),
			createGrepTool(),
			createFindTool(),
			...(allowWrite ? [wrapCheckoutBoundedTool(createWriteTool())] : []),
			...extraTools,
			...(webTools ? createWebTools(webTools) : []),
		],
		...(hooks.length > 0 ? { hooks } : {}),
	});
}

export const ReviewTools = createReviewTools();
