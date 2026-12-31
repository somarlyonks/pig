import { bearerEquals } from "../webcrypto-auth.ts";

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

export function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

export function requireRunnerBearer(
	request: Request,
	token: string | undefined,
): Response | null {
	const expected = token?.trim();
	if (!expected) return json({ error: "no runner is configured" }, 404);
	if (!bearerEquals(request.headers.get("authorization"), expected)) {
		return json({ error: "unauthorized" }, 401);
	}
	return null;
}
