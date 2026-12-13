import type { Extension } from "@earendil-works/pi-durable";
import {
	DEEPSEEK_TOOLS_BASE_URL,
	EXA_API_BASE_URL,
	createWebToolsExtension,
	resolveWebToolsOptions,
	type WebToolsOptions,
} from "../durable/web-tools.ts";

export { DEEPSEEK_TOOLS_BASE_URL, EXA_API_BASE_URL, resolveWebToolsOptions };
export type IlinkWebToolsOptions = WebToolsOptions;

/**
 * Workers-native `pi-durable` extension for iLink backed by the shared DeepSeek
 * Search and Fetch tools. Keeps the `pig.ilink-web-tools` extension name stable
 * for existing iLink DO conversations.
 */
export function createIlinkWebTools(options: IlinkWebToolsOptions): Extension {
	return createWebToolsExtension(options, "pig.ilink-web-tools");
}
