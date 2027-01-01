/**
 * Bounded request body reading over Web Streams. Works identically in
 * Cloudflare Workers and Node.js 22+ without Node-only imports.
 */

export interface BoundedBodyReader {
	read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
	cancel(reason?: unknown): Promise<unknown>;
	releaseLock(): void;
}

export interface BoundedBodyStream {
	getReader(): BoundedBodyReader;
	cancel?(reason?: unknown): Promise<unknown>;
}

export interface BoundedBodyRequest {
	readonly headers: { get(name: string): string | null };
	readonly body: BoundedBodyStream | null;
	arrayBuffer(): Promise<ArrayBuffer>;
}

export type BoundedBodyResult =
	| { ok: true; buffer: ArrayBuffer }
	| { ok: false; reason: "too_large" };

export interface ReadBoundedBodyOptions {
	onChunk?: (chunk: Uint8Array) => void;
}

export interface ReadBoundedStreamOptions extends ReadBoundedBodyOptions {
	/**
	 * Trusted size hint in bytes (e.g. R2 `object.size`). Used to reject
	 * oversized streams up front and pre-allocate a single contiguous buffer.
	 * Never pass an untrusted HTTP `content-length` header here.
	 */
	declaredLength?: number | null;
}

const CONTENT_LENGTH_PATTERN = /^\d+$/;

export function parseContentLength(header: string | null): number | null {
	if (!header) return null;
	const trimmed = header.trim();
	if (!CONTENT_LENGTH_PATTERN.test(trimmed)) return null;
	return Number(trimmed);
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): ArrayBuffer {
	if (totalBytes === 0) return new ArrayBuffer(0);
	const first = chunks[0];
	if (
		chunks.length === 1 &&
		first &&
		first.byteOffset === 0 &&
		first.byteLength === first.buffer.byteLength &&
		first.buffer instanceof ArrayBuffer
	) {
		return first.buffer;
	}
	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return combined.buffer;
}

/**
 * Reads a Web stream up to `maxBytes`. Pre-allocates one contiguous buffer when
 * a trusted `declaredLength` is provided and chunks arrive incrementally,
 * cancelling the reader as soon as accumulated bytes exceed `maxBytes`.
 */
export async function readBoundedStream(
	stream: BoundedBodyStream,
	maxBytes: number,
	options?: ReadBoundedStreamOptions,
): Promise<BoundedBodyResult> {
	if (!Number.isFinite(maxBytes) || maxBytes < 0) {
		throw new RangeError("maxBytes must be a non-negative finite number");
	}
	const declaredLength = options?.declaredLength ?? null;
	if (declaredLength !== null && declaredLength > maxBytes) {
		await stream.cancel?.().catch(() => {});
		return { ok: false, reason: "too_large" };
	}
	const reader = stream.getReader();
	let preallocated: Uint8Array<ArrayBuffer> | null = null;
	let chunks: Uint8Array[] | null = null;
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			const nextTotal = totalBytes + value.byteLength;
			if (nextTotal > maxBytes) {
				await reader.cancel().catch(() => {});
				return { ok: false, reason: "too_large" };
			}
			options?.onChunk?.(value);
			if (chunks !== null) {
				chunks.push(value);
			} else if (preallocated !== null) {
				if (nextTotal <= preallocated.byteLength) {
					preallocated.set(value, totalBytes);
				} else {
					chunks = totalBytes > 0 ? [preallocated.slice(0, totalBytes), value] : [value];
					preallocated = null;
				}
			} else if (
				declaredLength !== null &&
				declaredLength > 0 &&
				value.byteLength < declaredLength
			) {
				preallocated = new Uint8Array(declaredLength);
				preallocated.set(value, 0);
			} else {
				chunks = [value];
			}
			totalBytes = nextTotal;
		}
	} finally {
		reader.releaseLock();
	}
	if (preallocated !== null) {
		return {
			ok: true,
			buffer:
				totalBytes === preallocated.byteLength
					? preallocated.buffer
					: preallocated.buffer.slice(0, totalBytes),
		};
	}
	return { ok: true, buffer: concatChunks(chunks ?? [], totalBytes) };
}

/**
 * Reads a Fetch Request body up to `maxBytes`. Checks `content-length` before
 * touching the stream to reject declared oversized payloads early, then reads
 * chunk by chunk without pre-allocating from the untrusted header and cancels
 * the reader as soon as accumulated bytes exceed `maxBytes`.
 */
export async function readBoundedRequestBody(
	request: BoundedBodyRequest,
	maxBytes: number,
	options?: ReadBoundedBodyOptions,
): Promise<BoundedBodyResult> {
	if (!Number.isFinite(maxBytes) || maxBytes < 0) {
		throw new RangeError("maxBytes must be a non-negative finite number");
	}
	const declaredLength = parseContentLength(request.headers.get("content-length"));
	if (declaredLength !== null && declaredLength > maxBytes) {
		await request.body?.cancel?.().catch(() => {});
		return { ok: false, reason: "too_large" };
	}
	if (!request.body) {
		const buffer = await request.arrayBuffer();
		if (buffer.byteLength > maxBytes) {
			return { ok: false, reason: "too_large" };
		}
		if (buffer.byteLength > 0) {
			options?.onChunk?.(new Uint8Array(buffer));
		}
		return { ok: true, buffer };
	}
	return readBoundedStream(
		request.body,
		maxBytes,
		options?.onChunk ? { onChunk: options.onChunk } : undefined,
	);
}
