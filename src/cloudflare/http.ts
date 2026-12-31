export { json, requireRunnerBearer } from "../http-api.ts";

export interface RepoNamespace<Id = unknown> {
	idFromName(name: string): Id;
	get(id: Id): {
		fetch(
			input: string,
			init?: {
				method?: string;
				headers?: Record<string, string>;
				body?: RequestInit["body"];
			},
		): Promise<Response>;
	};
}
