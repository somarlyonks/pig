import { SseDecoder, type ServerSentEvent } from "@earendil-works/pi-ai/utils/sse";
import { asRecord } from "../../json.ts";
import { APIError, APIUserAbortError, OpenAIError } from "./errors.ts";
import { classifyRequestError, type RequestSignal } from "./signal.ts";

export type ParsedSseEvent =
	| { readonly kind: "skip" }
	| { readonly kind: "done" }
	| { readonly kind: "chunk"; readonly data: unknown };

type StreamState = "idle" | "reading" | "done" | "eof";
type ByteReader = ReadableStreamDefaultReader<Uint8Array>;
type ReadResult = Awaited<ReturnType<ByteReader["read"]>>;

function parseEventJson(data: string): unknown {
	try {
		return JSON.parse(data);
	} catch (cause) {
		throw new SyntaxError("Error reading response: malformed server-sent event JSON.", {
			cause,
		});
	}
}

function extractSseErrorPayload(event: ServerSentEvent, parsed: unknown): unknown | undefined {
	const record = asRecord(parsed);
	if (event.event === "error") {
		return record?.["error"] ?? parsed;
	}
	return record?.["error"] ? record["error"] : undefined;
}

export function parseSseEvent(event: ServerSentEvent, headers?: Headers): ParsedSseEvent {
	if (event.data === "") {
		return { kind: "skip" };
	}
	if (event.data.trim() === "[DONE]") {
		return { kind: "done" };
	}
	const parsed = parseEventJson(event.data);
	const errorPayload = extractSseErrorPayload(event, parsed);
	if (errorPayload !== undefined) {
		throw new APIError(undefined, errorPayload, undefined, headers);
	}
	return { kind: "chunk", data: parsed };
}

async function readNextChunk(reader: ByteReader, requestSignal: RequestSignal): Promise<ReadResult> {
	if (requestSignal.callerSignal?.aborted) {
		throw new APIUserAbortError({ cause: requestSignal.callerSignal.reason });
	}
	try {
		return await reader.read();
	} catch (error) {
		throw classifyRequestError(requestSignal, error, "read");
	}
}

function decodeSseEvents(decoder: SseDecoder, result: ReadResult): ServerSentEvent[] {
	if (result.done) {
		return decoder.end();
	}
	return result.value ? decoder.push(result.value) : [];
}

async function cleanupSseReader(
	reader: ByteReader,
	state: StreamState,
	requestSignal: RequestSignal,
): Promise<void> {
	if (state === "reading" || state === "done") {
		try {
			await reader.cancel();
		} catch {
			// Ignore stream cancellation errors during cleanup.
		}
	}
	if (state === "reading") {
		requestSignal.cancel();
	}
	reader.releaseLock();
}

export function createSseStream(
	response: Response,
	requestSignal: RequestSignal,
): AsyncIterable<unknown> {
	let state: StreamState = "idle";
	return {
		async *[Symbol.asyncIterator]() {
			if (state !== "idle") {
				throw new OpenAIError("Cannot iterate over a consumed stream.");
			}
			state = "reading";
			const body = response.body;
			if (!body) {
				state = "eof";
				return;
			}
			const decoder = new SseDecoder();
			const reader = body.getReader();
			try {
				for (;;) {
					const result = await readNextChunk(reader, requestSignal);
					for (const event of decodeSseEvents(decoder, result)) {
						const parsed = parseSseEvent(event, response.headers);
						if (parsed.kind === "done") {
							state = "done";
							return;
						}
						if (parsed.kind === "chunk") {
							yield parsed.data;
						}
					}
					if (result.done) {
						state = "eof";
						return;
					}
				}
			} finally {
				await cleanupSseReader(reader, state, requestSignal);
			}
		},
	};
}
