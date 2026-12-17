/** Settings a runner process needs to locate its workspace root. */
export interface RunnerConfig {
	workspaceRoot: string;
	remoteUrlForRepo?: (repo: string) => string;
}

export class RunnerError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "RunnerError";
		this.status = status;
	}
}
