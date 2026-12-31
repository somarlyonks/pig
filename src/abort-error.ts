export function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) {
		return signal.reason;
	}
	const error = new Error(
		typeof signal.reason === "string" && signal.reason.length > 0
			? signal.reason
			: "The operation was aborted",
	);
	error.name = "AbortError";
	return error;
}
