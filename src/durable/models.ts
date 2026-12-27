import type { Api, Model } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { builtinModels, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { registerModelGateway, type ModelGatewayConfig } from "./model-gateway.ts";

export {
	ModelResolutionError,
	clearModelResolutionCache,
	isThinkingLevel,
	resolveModel,
	type ModelRequest,
	type ResolveModelOptions,
	type ResolvedModel,
} from "./model-resolution.ts";

const builtinCatalogModels = getBuiltinModels as unknown as (
	provider: string,
) => Model<Api>[];

export function lookupBuiltinCatalogModel(
	provider: string,
	modelId: string,
): Model<Api> | undefined {
	return builtinCatalogModels(provider).find((model) => model.id === modelId);
}

export function createModelRuntime(
	gateway: ModelGatewayConfig | null = null,
): MutableModels {
	const models = builtinModels();
	if (gateway) {
		registerModelGateway(models, gateway, lookupBuiltinCatalogModel);
	}
	return models;
}
