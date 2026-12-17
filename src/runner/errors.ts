/** A runner-side failure that carries the HTTP status to answer with. */
export class RunnerError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "RunnerError";
		this.status = status;
	}
}
