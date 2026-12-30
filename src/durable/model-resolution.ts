import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Models, MutableModels, Provider } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@earendil-works/pi-durable";

const THINKING_LEVELS: readonly ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

/**
 * Symbol honored by `Models` proxy wrappers (such as `wrapModelsWithCacheRetention`)
 * so per-instance resolution caches and provider hints stay keyed to the underlying
 * `Models` instance.
 */
export const MODELS_TARGET_SYMBOL = Symbol.for("pig.modelsTarget");

export class ModelResolutionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ModelResolutionError";
	}
}

export interface ModelRequest {
	spec: string | null;
	thinking: string | null;
}

export interface ResolvedModel {
	ref: ModelRef;
	model: Model<Api>;
	thinking: ModelThinkingLevel | null;
}

export interface ResolveModelOptions {
	/** Bypass the per-instance memoization cache and query `models.getAvailable()` directly. */
	bypassCache?: boolean;
}

export interface UnbundledProviderHint {
	envKey: string;
	providerId: string;
	subpath: string;
}

interface ResolutionCacheState {
	entries: Map<string, ResolvedModel>;
	generation: number;
	providersSnapshot: readonly Provider[] | null;
	instrumented: boolean;
}

const resolutionCaches = new WeakMap<Models, ResolutionCacheState>();
const unbundledProviderHints = new WeakMap<Models, readonly UnbundledProviderHint[]>();

export function isThinkingLevel(value: string): value is ModelThinkingLevel {
	return (THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Unwraps `Models` proxy layers (such as `wrapModelsWithCacheRetention`) to the
 * underlying `Models` instance.
 */
export function unwrapModels(models: Models): Models {
	let current: Models = models;
	const seen = new Set<Models>();
	while (!seen.has(current)) {
		seen.add(current);
		const next = (current as unknown as Record<symbol, unknown>)[MODELS_TARGET_SYMBOL];
		if (next && typeof next === "object") {
			current = next as Models;
		} else {
			break;
		}
	}
	return current;
}

/**
 * Attaches metadata about configured direct-provider API keys whose provider
 * subpaths are not bundled into the active Worker profile so `resolveModel`
 * can produce an actionable `ModelResolutionError`.
 */
export function setUnbundledProviderHints(
	models: Models,
	hints: readonly UnbundledProviderHint[],
): void {
	const target = unwrapModels(models);
	if (hints.length === 0) {
		unbundledProviderHints.delete(target);
		return;
	}
	unbundledProviderHints.set(target, [...hints]);
}

/** Clears memoized `resolveModel` results for a `Models` instance. */
export function clearModelResolutionCache(models: Models): void {
	const state = resolutionCaches.get(unwrapModels(models));
	if (!state) return;
	state.entries.clear();
	state.generation += 1;
	state.providersSnapshot = null;
}

function readProvidersSnapshot(models: Models): readonly Provider[] | null {
	if (typeof models.getProviders !== "function") {
		return null;
	}
	return [...models.getProviders()];
}

function sameProviders(
	previous: readonly Provider[] | null,
	current: readonly Provider[] | null,
): boolean {
	if (previous === null || current === null) return true;
	if (previous.length !== current.length) return false;
	for (let i = 0; i < previous.length; i += 1) {
		if (previous[i] !== current[i]) return false;
	}
	return true;
}

function instrumentMutableModels(target: Models, state: ResolutionCacheState): void {
	if (state.instrumented) return;
	state.instrumented = true;

	const mutable = target as Partial<MutableModels>;
	const methods = ["setProvider", "deleteProvider", "clearProviders"] as const;
	for (const method of methods) {
		const original = mutable[method];
		if (typeof original !== "function") continue;
		const wrapped = function (this: unknown, ...args: unknown[]): unknown {
			state.entries.clear();
			state.generation += 1;
			state.providersSnapshot = null;
			return (original as (...callArgs: unknown[]) => unknown).apply(this, args);
		};
		try {
			Object.defineProperty(target, method, {
				value: wrapped,
				configurable: true,
				writable: true,
			});
		} catch {
			// Non-configurable or frozen target; fall back to providersSnapshot check.
		}
	}
}

function getCacheState(target: Models): ResolutionCacheState {
	let state = resolutionCaches.get(target);
	if (!state) {
		state = {
			entries: new Map(),
			generation: 0,
			providersSnapshot: null,
			instrumented: false,
		};
		resolutionCaches.set(target, state);
	}
	instrumentMutableModels(target, state);
	return state;
}

function splitProvider(
	models: Models,
	spec: string,
): { provider: string | null; modelId: string } {
	const slash = spec.indexOf("/");
	if (slash > 0) {
		const provider = spec.slice(0, slash);
		if (models.getProvider(provider)) {
			return { provider, modelId: spec.slice(slash + 1) };
		}
	}
	return { provider: null, modelId: spec };
}

function parseRequest(
	modelSpec: string | null | undefined,
	thinkingSpec: string | null | undefined,
): ModelRequest {
	let spec = modelSpec?.trim() || null;
	let thinking = thinkingSpec?.trim() || null;

	if (spec) {
		const lastColon = spec.lastIndexOf(":");
		if (lastColon > 0) {
			const suffix = spec.slice(lastColon + 1);
			if (isThinkingLevel(suffix)) {
				thinking = thinking ?? suffix;
				spec = spec.slice(0, lastColon);
			}
		}
	}

	if (thinking !== null && !isThinkingLevel(thinking)) {
		throw new ModelResolutionError(
			`Invalid thinking level "${thinking}". Use ${THINKING_LEVELS.join(", ")}.`,
		);
	}

	return { spec, thinking };
}

function modelLabel(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

function findModel(
	models: Models,
	request: ModelRequest,
	available: readonly Model<Api>[],
): Model<Api> | null {
	if (request.spec === null) {
		return null;
	}
	const { provider, modelId } = splitProvider(models, request.spec);
	const matches = (model: Model<Api>): boolean =>
		provider === null || model.provider === provider;
	const exact = available.find(
		(model) => matches(model) && model.id.toLowerCase() === modelId.toLowerCase(),
	);
	if (exact) return exact;
	const fuzzy = available.find(
		(model) =>
			matches(model) &&
			(model.id.toLowerCase().includes(modelId.toLowerCase()) ||
				model.name.toLowerCase().includes(modelId.toLowerCase())),
	);
	if (fuzzy) return fuzzy;
	const all = models.getModels();
	return (
		all.find(
			(model) => matches(model) && model.id.toLowerCase() === modelId.toLowerCase(),
		) ??
		all.find(
			(model) =>
				matches(model) &&
				(model.id.toLowerCase().includes(modelId.toLowerCase()) ||
					model.name.toLowerCase().includes(modelId.toLowerCase())),
		) ??
		null
	);
}

function availableSummary(available: readonly Model<Api>[]): string {
	if (available.length === 0) {
		return "No model providers have credentials configured. Set a provider API key (for example ANTHROPIC_API_KEY or OPENAI_API_KEY) or declare PIG_MODEL_GATEWAY.";
	}
	const labels = available.slice(0, 12).map(modelLabel).join(", ");
	return `Available models: ${labels}${available.length > 12 ? ", …" : ""}.`;
}

function activeUnbundledHints(target: Models): readonly UnbundledProviderHint[] {
	const hints = unbundledProviderHints.get(target);
	if (!hints || hints.length === 0) return [];
	return hints.filter((hint) => !target.getProvider(hint.providerId));
}

function formatUnbundledHints(hints: readonly UnbundledProviderHint[]): string {
	const keys = hints.map((hint) => `${hint.envKey} -> "${hint.providerId}"`).join(", ");
	const subpaths = hints.map((hint) => `"${hint.subpath}"`).join(", ");
	return `Direct provider API keys are configured (${keys}), but their provider subpaths (${subpaths}) are not bundled in this Cloudflare Worker profile. Enable the provider subpath in CLOUDFLARE_DIRECT_PROVIDERS or configure PIG_MODEL_GATEWAY.`;
}

function unbundledProviderMessage(
	target: Models,
	spec: string | null,
	available: readonly Model<Api>[],
): string | null {
	const hints = activeUnbundledHints(target);
	if (hints.length === 0) return null;

	if (spec !== null) {
		const slash = spec.indexOf("/");
		if (slash > 0) {
			const requestedProvider = spec.slice(0, slash);
			const matched = hints.find((hint) => hint.providerId === requestedProvider);
			if (matched) {
				return `Could not find model "${spec}". Provider "${matched.providerId}" is not bundled in this Cloudflare Worker profile (${matched.envKey} is set). Enable "${matched.subpath}" in CLOUDFLARE_DIRECT_PROVIDERS or configure PIG_MODEL_GATEWAY.`;
			}
			if (target.getProvider(requestedProvider)) {
				return null;
			}
		}
		if (available.length > 0) {
			return null;
		}
		return `Could not find model "${spec}". ${formatUnbundledHints(hints)}`;
	}

	if (available.length === 0) {
		return `No bundled model providers are available. ${formatUnbundledHints(hints)}`;
	}
	return null;
}

export async function resolveModel(
	models: Models,
	modelSpec: string | null | undefined,
	thinkingSpec: string | null | undefined,
	options?: ResolveModelOptions,
): Promise<ResolvedModel> {
	const request = parseRequest(modelSpec, thinkingSpec);
	const target = unwrapModels(models);
	const cacheKey = JSON.stringify([request.spec, request.thinking]);
	const useCache = options?.bypassCache !== true;
	const state = getCacheState(target);

	if (useCache) {
		const currentProviders = readProvidersSnapshot(target);
		if (!sameProviders(state.providersSnapshot, currentProviders)) {
			state.entries.clear();
			state.generation += 1;
			state.providersSnapshot = currentProviders;
		}
		const cached = state.entries.get(cacheKey);
		if (cached) {
			return cached;
		}
	}

	const generationBefore = state.generation;
	const available = (await models.getAvailable()) as readonly Model<Api>[];

	let resolved: ResolvedModel;
	if (request.spec === null) {
		const fallback = available[0];
		if (!fallback) {
			const unbundled = unbundledProviderMessage(target, null, available);
			throw new ModelResolutionError(unbundled ?? availableSummary(available));
		}
		resolved = {
			ref: { provider: fallback.provider, modelId: fallback.id },
			model: fallback,
			thinking: request.thinking as ModelThinkingLevel | null,
		};
	} else {
		const model = findModel(models, request, available);
		if (!model) {
			const unbundled = unbundledProviderMessage(target, request.spec, available);
			throw new ModelResolutionError(
				unbundled ?? `Could not find model "${request.spec}". ${availableSummary(available)}`,
			);
		}
		resolved = {
			ref: { provider: model.provider, modelId: model.id },
			model,
			thinking: request.thinking as ModelThinkingLevel | null,
		};
	}

	if (useCache && state.generation === generationBefore) {
		state.providersSnapshot = readProvidersSnapshot(target);
		state.entries.set(cacheKey, resolved);
	}

	return resolved;
}
