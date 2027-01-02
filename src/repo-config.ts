import { parseYamlSubset as parseYaml } from "./yaml-subset.ts";
import { asRecord } from "./json.ts";
import { errorMessage } from "./error-text.ts";

export type RequestChangesPolicy = "blocker" | "any" | "never";

export interface RepoConfig {
	version: 1;
	agent: {
		model: string | null;
		thinking: string | null;
		timeoutMinutes: number;
	};
	review: {
		auto: boolean;
		skipDrafts: boolean;
		requestChangesOn: RequestChangesPolicy;
		allowApprove: boolean;
		maxFindings: number;
	};
	work: {
		branchPrefix: string;
		allowWorkflowChanges: boolean;
	};
	permissions: {
		allow: string[];
	};
}

export interface RepoConfigResult {
	config: RepoConfig;
	warnings: string[];
}

export function defaultRepoConfig(defaultTimeoutMinutes = 30): RepoConfig {
	return {
		version: 1,
		agent: {
			model: null,
			thinking: null,
			timeoutMinutes: defaultTimeoutMinutes,
		},
		review: {
			auto: true,
			skipDrafts: true,
			requestChangesOn: "blocker",
			allowApprove: false,
			maxFindings: 30,
		},
		work: {
			branchPrefix: "pig/",
			allowWorkflowChanges: false,
		},
		permissions: {
			allow: [],
		},
	};
}

function isValidBranchPrefix(prefix: string): boolean {
	return (
		prefix.length <= 40 &&
		!prefix.includes("..") &&
		!prefix.includes("//") &&
		/^[A-Za-z0-9][A-Za-z0-9._/-]*\/$/.test(prefix)
	);
}

const GITHUB_USERNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

interface SectionReader {
	str(key: string): string | null | undefined;
	bool(key: string, fallback: boolean): boolean;
	int(key: string, min: number, max: number, fallback: number): number;
}

function createSectionReader(
	root: Record<string, unknown>,
	prefix: string,
	warnings: string[],
): SectionReader | null {
	const raw = asRecord(root[prefix]);
	if (!raw) return null;
	return {
		str(key: string): string | null | undefined {
			const value = raw[key];
			if (value === undefined) return undefined;
			if (typeof value !== "string") {
				warnings.push(`${prefix}.${key} must be a string`);
				return undefined;
			}
			const trimmed = value.trim();
			return trimmed === "" ? null : trimmed;
		},
		bool(key: string, fallback: boolean): boolean {
			const value = raw[key];
			if (value === undefined) return fallback;
			if (typeof value !== "boolean") {
				warnings.push(`${prefix}.${key} must be true or false`);
				return fallback;
			}
			return value;
		},
		int(key: string, min: number, max: number, fallback: number): number {
			const value = raw[key];
			if (value === undefined) return fallback;
			if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
				warnings.push(`${prefix}.${key} must be an integer between ${min} and ${max}`);
				return fallback;
			}
			return value as number;
		},
	};
}

function isRequestChangesPolicy(value: string | null): value is RequestChangesPolicy {
	return value === "blocker" || value === "any" || value === "never";
}

function applyAgentConfig(
	root: Record<string, unknown>,
	config: RepoConfig,
	warnings: string[],
): void {
	const agent = createSectionReader(root, "agent", warnings);
	if (!agent) return;
	const model = agent.str("model");
	if (model !== undefined) config.agent.model = model;
	const thinking = agent.str("thinking");
	if (thinking !== undefined) config.agent.thinking = thinking;
	config.agent.timeoutMinutes = agent.int("timeout_minutes", 1, 1440, config.agent.timeoutMinutes);
}

function applyReviewConfig(
	root: Record<string, unknown>,
	config: RepoConfig,
	warnings: string[],
): void {
	const review = createSectionReader(root, "review", warnings);
	if (!review) return;
	config.review.auto = review.bool("auto", config.review.auto);
	config.review.skipDrafts = review.bool("skip_drafts", config.review.skipDrafts);
	const requestChangesOn = review.str("request_changes_on");
	if (requestChangesOn !== undefined) {
		if (isRequestChangesPolicy(requestChangesOn)) {
			config.review.requestChangesOn = requestChangesOn;
		} else {
			warnings.push("review.request_changes_on must be blocker, any, or never");
		}
	}
	config.review.allowApprove = review.bool("allow_approve", config.review.allowApprove);
	config.review.maxFindings = review.int("max_findings", 1, 50, config.review.maxFindings);
}

function applyWorkConfig(
	root: Record<string, unknown>,
	config: RepoConfig,
	warnings: string[],
): void {
	const work = createSectionReader(root, "work", warnings);
	if (!work) return;
	const branchPrefix = work.str("branch_prefix");
	if (branchPrefix !== undefined) {
		if (branchPrefix && isValidBranchPrefix(branchPrefix)) {
			config.work.branchPrefix = branchPrefix;
		} else {
			warnings.push(
				"work.branch_prefix must be a safe branch prefix ending in / (letters, digits, . _ - /)",
			);
		}
	}
	config.work.allowWorkflowChanges = work.bool(
		"allow_workflow_changes",
		config.work.allowWorkflowChanges,
	);
}

function applyPermissionsConfig(
	root: Record<string, unknown>,
	config: RepoConfig,
	warnings: string[],
): void {
	const permissions = asRecord(root.permissions);
	if (!permissions || permissions.allow === undefined) return;
	const allow = permissions.allow;
	if (!Array.isArray(allow) || allow.some((entry) => typeof entry !== "string")) {
		warnings.push("permissions.allow must be a list of GitHub usernames");
		return;
	}
	const names = allow
		.map((entry) => (entry as string).trim())
		.filter((entry) => GITHUB_USERNAME_RE.test(entry))
		.map((entry) => entry.toLowerCase());
	if (names.length !== allow.length) {
		warnings.push("permissions.allow contains invalid GitHub usernames");
	}
	config.permissions.allow = [...new Set(names)];
}

export function parseRepoConfig(text: string, defaults: RepoConfig): RepoConfigResult {
	const warnings: string[] = [];
	if (text.trim() === "") {
		return { config: defaults, warnings };
	}
	let parsed: unknown;
	try {
		parsed = parseYaml(text);
	} catch (error) {
		return {
			config: defaults,
			warnings: [`Invalid YAML: ${errorMessage(error)}`],
		};
	}

	const root = asRecord(parsed);
	if (!root) {
		return { config: defaults, warnings: ["Configuration must be a YAML mapping"] };
	}

	const config: RepoConfig = {
		version: 1,
		agent: { ...defaults.agent },
		review: { ...defaults.review },
		work: { ...defaults.work },
		permissions: { allow: [...defaults.permissions.allow] },
	};

	if (root.version !== undefined && root.version !== 1) {
		warnings.push("version must be 1");
	}

	applyAgentConfig(root, config, warnings);
	applyReviewConfig(root, config, warnings);
	applyWorkConfig(root, config, warnings);
	applyPermissionsConfig(root, config, warnings);

	return { config, warnings };
}
