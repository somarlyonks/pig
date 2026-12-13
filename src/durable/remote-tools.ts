import {
	defineExtension,
	defineTool,
	type Extension,
	type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { AgentWorkspaceDoc } from "./agent-workspace-doc.ts";
import type {
	RunnerFindInput,
	RunnerGrepInput,
	RunnerTransport,
} from "./remote-runner.ts";
import { createWebTools, type WebToolsOptions } from "./web-tools.ts";
import { createSecretMaskingHook, type SecretMasker } from "../secrets.ts";

type Json = { [key: string]: JsonValue };

const pathSchema = {
	type: "object",
	properties: {
		path: { type: "string", description: "Path relative to the repository checkout." },
	},
	required: ["path"],
	additionalProperties: false,
} as const;

const readSchema = pathSchema;

const writeSchema = {
	type: "object",
	properties: {
		path: { type: "string", description: "Path relative to the repository checkout." },
		content: { type: "string", description: "Full file content." },
	},
	required: ["path", "content"],
	additionalProperties: false,
} as const;

const editSchema = {
	type: "object",
	properties: {
		path: { type: "string", description: "Path relative to the repository checkout." },
		edits: {
			type: "array",
			items: {
				type: "object",
				properties: {
					oldText: { type: "string" },
					newText: { type: "string" },
				},
				required: ["oldText", "newText"],
				additionalProperties: false,
			},
		},
	},
	required: ["path", "edits"],
	additionalProperties: false,
} as const;

const listSchema = {
	type: "object",
	properties: {
		path: {
			type: "string",
			description: "Directory relative to the repository checkout; defaults to the root.",
		},
	},
	additionalProperties: false,
} as const;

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

const bashSchema = {
	type: "object",
	properties: {
		command: { type: "string", description: "Shell command to run in the checkout." },
		timeout: { type: "number", description: "Timeout in seconds." },
	},
	required: ["command"],
	additionalProperties: false,
} as const;

function textResult(text: string, details?: Json) {
	return {
		output: [{ type: "text" as const, text }],
		...(details ? { details } : {}),
	};
}

function errorResult(text: string) {
	return { output: [{ type: "text" as const, text }], isError: true };
}

async function workspaceIdFor(
	api: ToolExecutionApi,
	context: Context,
): Promise<string> {
	const doc = await api.snapshot(AgentWorkspaceDoc, api.conversationId, context);
	if (!doc?.workspaceId) {
		throw new Error("This conversation has no remote workspace.");
	}
	return doc.workspaceId;
}

function isReviewResultPath(path: string): boolean {
	const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
	return normalized === ".pig/review.json";
}

const MAX_REMOTE_OUTPUT_CHARS = 48_000;

function capOutput(text: string): string {
	if (text.length <= MAX_REMOTE_OUTPUT_CHARS) return text;
	return `${text.slice(0, MAX_REMOTE_OUTPUT_CHARS)}\n…(output truncated at ${MAX_REMOTE_OUTPUT_CHARS} chars)`;
}

function createReadTool(client: RunnerTransport) {
	return defineTool({
		name: "read",
		description: "Read a text file from the repository checkout.",
		parameters: readSchema,
		replay: "safe",
		execute: async (args, api, context) => {
			const { path } = args as { path: string };
			const content = await client.read(await workspaceIdFor(api, context), path);
			return content.content === null
				? errorResult(`File not found: ${path}`)
				: textResult(capOutput(content.content), { path });
		},
	});
}

function createListTool(client: RunnerTransport) {
	return defineTool({
		name: "list",
		description: "List a directory in the repository checkout.",
		parameters: listSchema,
		replay: "safe",
		execute: async (args, api, context) => {
			const { path } = args as { path?: string };
			const result = await client.list(
				await workspaceIdFor(api, context),
				path ?? ".",
			);
			const text = result.entries
				.map((entry) =>
					entry.kind === "directory" ? `${entry.name}/` : entry.name,
				)
				.join("\n");
			return textResult(capOutput(text || "(empty)"), { path: path ?? "." });
		},
	});
}

function createGrepTool(client: RunnerTransport) {
	return defineTool({
		name: "grep",
		description:
			"Search text inside the repository checkout (respects .gitignore, skips .git). Read-only and bounded.",
		parameters: grepSchema,
		replay: "safe",
		execute: async (args, api, context) => {
			const input = args as RunnerGrepInput;
			const result = await client.grep(await workspaceIdFor(api, context), input);
			if (result.matches === 0) return textResult("(no matches)");
			const suffix = result.truncated ? "\n…(results truncated)" : "";
			return textResult(capOutput(`${result.output}${suffix}`), {
				matches: result.matches,
				truncated: result.truncated,
			});
		},
	});
}

function createFindTool(client: RunnerTransport) {
	return defineTool({
		name: "find",
		description:
			"Find files in the repository checkout by optional glob pattern (respects .gitignore, skips .git). Read-only and bounded.",
		parameters: findSchema,
		replay: "safe",
		execute: async (args, api, context) => {
			const input = args as RunnerFindInput;
			const result = await client.find(await workspaceIdFor(api, context), input);
			if (result.files.length === 0) return textResult("(no files matched)");
			const suffix = result.truncated ? "\n…(results truncated)" : "";
			return textResult(capOutput(`${result.files.join("\n")}${suffix}`), {
				count: result.files.length,
				truncated: result.truncated,
			});
		},
	});
}

function createWriteTool(client: RunnerTransport, reviewOnly: boolean) {
	return defineTool({
		name: "write",
		description: reviewOnly
			? "Write the review result to .pig/review.json."
			: "Create or overwrite a file in the repository checkout.",
		parameters: writeSchema,
		replay: "unsafe",
		execute: async (args, api, context) => {
			const { path, content } = args as { path: string; content: string };
			if (reviewOnly && !isReviewResultPath(path)) {
				return errorResult("Review jobs may only write .pig/review.json.");
			}
			await client.write(await workspaceIdFor(api, context), path, content);
			return textResult(`Wrote ${path}`, { path });
		},
	});
}

function createEditTool(client: RunnerTransport) {
	return defineTool({
		name: "edit",
		description: "Replace exact text in a file in the repository checkout.",
		parameters: editSchema,
		replay: "unsafe",
		execute: async (args, api, context) => {
			const { path, edits } = args as {
				path: string;
				edits: { oldText: string; newText: string }[];
			};
			await client.edit(await workspaceIdFor(api, context), path, edits);
			return textResult(`Edited ${path}`, { path, edits: edits.length });
		},
	});
}

function createBashTool(client: RunnerTransport) {
	return defineTool({
		name: "bash",
		description: "Run a shell command in the repository checkout.",
		parameters: bashSchema,
		replay: "unsafe",
		execute: async (args, api, context) => {
			const { command, timeout } = args as { command: string; timeout?: number };
			const result = await client.bash(
				await workspaceIdFor(api, context),
				command,
				timeout,
			);
			const rawText = result.exitCode === 0
				? result.output
				: `${result.output}\n[exit code ${result.exitCode}]`;
			return {
				output: [{ type: "text" as const, text: capOutput(rawText) }],
				...(result.exitCode === 0 ? {} : { isError: true }),
				details: {
					exitCode: result.exitCode,
					truncated: result.truncated,
				},
			};
		},
	});
}

export interface RemoteToolsOptions {
	webTools?: WebToolsOptions | null;
	secrets?: SecretMasker | null;
}

function normalizeRemoteOptions(
	input?: WebToolsOptions | RemoteToolsOptions | null,
): RemoteToolsOptions {
	if (!input) return {};
	if ("apiKey" in input || "exaApiKey" in input) return { webTools: input };
	return input;
}

export function createRemoteWorkTools(
	client: RunnerTransport,
	options?: WebToolsOptions | RemoteToolsOptions | null,
): Extension {
	const { webTools, secrets } = normalizeRemoteOptions(options);
	return defineExtension({
		name: "pig.remote-work-tools",
		tools: [
			createReadTool(client),
			createListTool(client),
			createGrepTool(client),
			createFindTool(client),
			createWriteTool(client, false),
			createEditTool(client),
			createBashTool(client),
			...(webTools ? createWebTools(webTools) : []),
		],
		...(secrets ? { hooks: [createSecretMaskingHook(secrets)] } : {}),
	});
}

export function createRemoteReviewTools(
	client: RunnerTransport,
	options?: WebToolsOptions | RemoteToolsOptions | null,
): Extension {
	const { webTools, secrets } = normalizeRemoteOptions(options);
	return defineExtension({
		name: "pig.remote-review-tools",
		tools: [
			createReadTool(client),
			createListTool(client),
			createGrepTool(client),
			createFindTool(client),
			createWriteTool(client, true),
			...(webTools ? createWebTools(webTools) : []),
		],
		...(secrets ? { hooks: [createSecretMaskingHook(secrets)] } : {}),
	});
}
