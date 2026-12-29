import type {
	Api,
	ApiKeyAuth,
	Model,
	ModelCost,
	ModelInputModality,
} from "@earendil-works/pi-ai";
import { createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { asRecord } from "../json.ts";
import { errorMessage } from "../error-text.ts";

/** Provider id a gateway registers under, so `PIG_MODEL=gateway/<model id>`. */
export const MODEL_GATEWAY_PROVIDER_ID = "gateway";

const CHAT_COMPLETIONS_API = "openai-completions";
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 16_384;
const FREE_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const MODEL_FIELDS = new Set([
	"id",
	"alias",
	"name",
	"reasoning",
	"input",
	"contextWindow",
	"maxTokens",
	"cost",
	"compat",
	"thinkingLevelMap",
]);
const COST_FIELDS = new Set(["input", "output", "cacheRead", "cacheWrite"]);

export class ModelGatewayConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ModelGatewayConfigError";
	}
}

/** One model a gateway serves, with nulls for anything left to the catalog. */
export interface ModelGatewayModel {
	id: string;
	/** `<provider>/<model>` in Pi's catalog whose specification this model inherits. */
	alias: string | null;
	name: string | null;
	reasoning: boolean | null;
	input: ModelInputModality[] | null;
	contextWindow: number | null;
	maxTokens: number | null;
	cost: ModelCost | null;
	compat?: Record<string, unknown> | null;
	thinkingLevelMap?: Record<string, unknown> | null;
}

export interface SerializedModelGateway {
	baseUrl: string;
	apiKey: string;
	models: Array<Record<string, unknown>>;
}

export interface ModelGatewayConfig {
	baseUrl: string;
	apiKey: string;
	models: ModelGatewayModel[];
}

/** Optional lookup for inheriting metadata from a model catalog without statically bundling it. */
export type CatalogModelLookup = (
	provider: string,
	modelId: string,
) => Model<Api> | undefined;

/**
 * Parses a gateway declaration: an OpenAI-compatible endpoint plus the models
 * it serves. Returns null when nothing is configured; throws on malformed input
 * so a typo fails startup instead of silently falling back to another model.
 */
export function parseModelGateway(
	raw: string | null | undefined,
	variable = "PIG_MODEL_GATEWAY",
): ModelGatewayConfig | null {
	const text = raw?.trim();
	if (!text) {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new ModelGatewayConfigError(
			`${variable} is not valid JSON: ${errorMessage(error)}`,
		);
	}
	const record = asRecord(parsed);
	if (!record) {
		throw new ModelGatewayConfigError(`${variable} must be a JSON object`);
	}
	rejectUnknownFields(record, new Set(["baseUrl", "apiKey", "models"]), variable);
	return {
		baseUrl: readBaseUrl(record["baseUrl"], variable),
		apiKey: readRequiredString(record["apiKey"], "apiKey", variable),
		models: readModels(record["models"], variable),
	};
}

/** Registers the gateway over the providers of a model runtime. */
export function registerModelGateway(
	models: MutableModels,
	gateway: ModelGatewayConfig,
	lookupCatalogModel?: CatalogModelLookup,
): void {
	models.setProvider(
		createProvider({
			id: MODEL_GATEWAY_PROVIDER_ID,
			name: "Model gateway",
			baseUrl: gateway.baseUrl,
			auth: { apiKey: literalApiKeyAuth(gateway.apiKey) },
			models: gateway.models.map((entry) =>
				gatewayModel(entry, gateway.baseUrl, lookupCatalogModel),
			),
			api: openAICompletionsApi(),
		}),
	);
}

/**
 * Builds a model from the gateway entry: explicit fields win, then the alias'
 * catalog entry (when a catalog lookup is supplied), then defaults. A catalog
 * entry contributes wire details (`compat`, `thinkingLevelMap`) only when it
 * speaks the OpenAI chat API the gateway is registered with, so an aliased
 * Anthropic or Google model cannot make PiG send a protocol the gateway cannot
 * relay. Its wire-agnostic metadata (name, limits, cost) still applies.
 */
export function gatewayModel(
	entry: ModelGatewayModel,
	baseUrl: string,
	lookupCatalogModel?: CatalogModelLookup,
): Model<Api> {
	const spec = catalogModel(entry.alias ?? entry.id, lookupCatalogModel);
	const wire = spec?.api === CHAT_COMPLETIONS_API ? spec : undefined;
	const thinkingLevelMap = (entry.thinkingLevelMap ?? wire?.thinkingLevelMap) as
		| Model<Api>["thinkingLevelMap"]
		| undefined;
	const compat = (
		entry.compat
			? wire?.compat && typeof wire.compat === "object"
				? { ...(wire.compat as Record<string, unknown>), ...entry.compat }
				: { ...entry.compat }
			: wire?.compat
	) as Model<Api>["compat"] | undefined;
	return {
		id: entry.id,
		name: entry.name ?? spec?.name ?? entry.id,
		api: CHAT_COMPLETIONS_API,
		provider: MODEL_GATEWAY_PROVIDER_ID,
		baseUrl,
		reasoning: entry.reasoning ?? spec?.reasoning ?? false,
		input: entry.input ?? spec?.input ?? ["text"],
		cost: entry.cost ?? spec?.cost ?? FREE_COST,
		contextWindow: entry.contextWindow ?? spec?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: entry.maxTokens ?? spec?.maxTokens ?? DEFAULT_MAX_TOKENS,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		...(compat ? { compat } : {}),
	};
}

/**
 * Expands `alias` entries against a catalog lookup into explicit model fields
 * so environments without a bundled catalog (such as the Cloudflare Worker)
 * keep full reasoning, input, limits, cost, compat, and thinkingLevelMap
 * metadata. Throws `ModelGatewayConfigError` when an explicit `alias` cannot
 * be resolved from the catalog.
 */
export function materializeModelGateway(
	gateway: ModelGatewayConfig,
	lookupCatalogModel: CatalogModelLookup,
): SerializedModelGateway {
	const models = gateway.models.map((entry) => {
		if (entry.alias && !catalogModel(entry.alias, lookupCatalogModel)) {
			throw new ModelGatewayConfigError(
				`Model "${entry.id}" alias "${entry.alias}" was not found in the builtin catalog`,
			);
		}
		const resolved = gatewayModel(entry, gateway.baseUrl, lookupCatalogModel);
		const record: Record<string, unknown> = {
			id: resolved.id,
			...(resolved.name !== resolved.id ? { name: resolved.name } : {}),
			reasoning: resolved.reasoning,
			input: [...resolved.input],
			contextWindow: resolved.contextWindow,
			maxTokens: resolved.maxTokens,
		};
		if (
			resolved.cost.input > 0 ||
			resolved.cost.output > 0 ||
			resolved.cost.cacheRead > 0 ||
			resolved.cost.cacheWrite > 0
		) {
			record["cost"] = { ...resolved.cost };
		}
		if (resolved.compat && typeof resolved.compat === "object") {
			record["compat"] = { ...(resolved.compat as Record<string, unknown>) };
		}
		if (resolved.thinkingLevelMap && typeof resolved.thinkingLevelMap === "object") {
			record["thinkingLevelMap"] = {
				...(resolved.thinkingLevelMap as Record<string, unknown>),
			};
		}
		return record;
	});
	return {
		baseUrl: gateway.baseUrl,
		apiKey: gateway.apiKey,
		models,
	};
}

function literalApiKeyAuth(apiKey: string): ApiKeyAuth {
	return {
		name: "Model gateway API key",
		resolve: async () => ({ auth: { apiKey }, source: "model gateway" }),
	};
}

function catalogModel(
	spec: string,
	lookupCatalogModel?: CatalogModelLookup,
): Model<Api> | undefined {
	if (!lookupCatalogModel) {
		return undefined;
	}
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) {
		return undefined;
	}
	const provider = spec.slice(0, slash);
	const modelId = spec.slice(slash + 1);
	return lookupCatalogModel(provider, modelId);
}

function readModels(value: unknown, variable: string): ModelGatewayModel[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new ModelGatewayConfigError(`${variable} needs a non-empty models array`);
	}
	return value.map((entry) => readModel(entry, variable));
}

function readModel(entry: unknown, variable: string): ModelGatewayModel {
	if (typeof entry === "string") {
		return blankGatewayModel(readRequiredString(entry, "models[]", variable));
	}
	const record = asRecord(entry);
	if (!record) {
		throw new ModelGatewayConfigError(
			`${variable} models entries must be a model id or an object`,
		);
	}
	rejectUnknownFields(record, MODEL_FIELDS, `${variable} models[]`);
	return {
		id: readRequiredString(record["id"], "models[].id", variable),
		alias: readOptionalString(record["alias"], "models[].alias", variable),
		name: readOptionalString(record["name"], "models[].name", variable),
		reasoning: readOptionalBoolean(record["reasoning"], "models[].reasoning", variable),
		input: readInput(record["input"], variable),
		contextWindow: readOptionalSize(record["contextWindow"], "models[].contextWindow", variable),
		maxTokens: readOptionalSize(record["maxTokens"], "models[].maxTokens", variable),
		cost: readCost(record["cost"], variable),
		compat: readOptionalRecord(record["compat"], "models[].compat", variable),
		thinkingLevelMap: readOptionalRecord(
			record["thinkingLevelMap"],
			"models[].thinkingLevelMap",
			variable,
		),
	};
}

function blankGatewayModel(id: string): ModelGatewayModel {
	return {
		id,
		alias: null,
		name: null,
		reasoning: null,
		input: null,
		contextWindow: null,
		maxTokens: null,
		cost: null,
		compat: null,
		thinkingLevelMap: null,
	};
}

function readBaseUrl(value: unknown, variable: string): string {
	const baseUrl = readRequiredString(value, "baseUrl", variable).replace(/\/+$/, "");
	if (!/^https?:\/\//i.test(baseUrl)) {
		throw new ModelGatewayConfigError(
			`${variable} baseUrl must start with http:// or https://`,
		);
	}
	return baseUrl;
}

function readInput(value: unknown, variable: string): ModelInputModality[] | null {
	if (value === undefined) {
		return null;
	}
	if (!Array.isArray(value) || value.length === 0) {
		throw new ModelGatewayConfigError(
			`${variable} models[].input must be a non-empty array`,
		);
	}
	const input: ModelInputModality[] = [];
	for (const modality of value) {
		if (modality !== "text" && modality !== "image") {
			throw new ModelGatewayConfigError(
				`${variable} models[].input accepts only "text" and "image"`,
			);
		}
		input.push(modality);
	}
	return input;
}

function readCost(value: unknown, variable: string): ModelCost | null {
	if (value === undefined) {
		return null;
	}
	const record = asRecord(value);
	if (!record) {
		throw new ModelGatewayConfigError(`${variable} models[].cost must be an object`);
	}
	rejectUnknownFields(record, COST_FIELDS, `${variable} models[].cost`);
	const read = (name: keyof ModelCost): number =>
		readNonNegativeNumber(record[name], `models[].cost.${name}`, variable) ?? 0;
	return {
		input: read("input"),
		output: read("output"),
		cacheRead: read("cacheRead"),
		cacheWrite: read("cacheWrite"),
	};
}

function readOptionalSize(
	value: unknown,
	field: string,
	variable: string,
): number | null {
	if (value === undefined) {
		return null;
	}
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new ModelGatewayConfigError(`${variable} ${field} must be a positive integer`);
	}
	return value;
}

function readNonNegativeNumber(
	value: unknown,
	field: string,
	variable: string,
): number | null {
	if (value === undefined) {
		return null;
	}
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new ModelGatewayConfigError(
			`${variable} ${field} must be a non-negative number`,
		);
	}
	return value;
}

function readOptionalBoolean(
	value: unknown,
	field: string,
	variable: string,
): boolean | null {
	if (value === undefined) {
		return null;
	}
	if (typeof value !== "boolean") {
		throw new ModelGatewayConfigError(`${variable} ${field} must be true or false`);
	}
	return value;
}

function readOptionalRecord(
	value: unknown,
	field: string,
	variable: string,
): Record<string, unknown> | null {
	if (value === undefined) {
		return null;
	}
	const record = asRecord(value);
	if (!record) {
		throw new ModelGatewayConfigError(`${variable} ${field} must be an object`);
	}
	return { ...record };
}

function readOptionalString(
	value: unknown,
	field: string,
	variable: string,
): string | null {
	return value === undefined ? null : readRequiredString(value, field, variable);
}

function readRequiredString(value: unknown, field: string, variable: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new ModelGatewayConfigError(
			`${variable} ${field} must be a non-empty string`,
		);
	}
	return value.trim();
}

function rejectUnknownFields(
	record: Record<string, unknown>,
	allowed: ReadonlySet<string>,
	where: string,
): void {
	for (const field of Object.keys(record)) {
		if (!allowed.has(field)) {
			throw new ModelGatewayConfigError(
				`${where} does not accept the field ${field}; use ${[...allowed].join(", ")}`,
			);
		}
	}
}

