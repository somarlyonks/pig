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
 * Reads a Fetch Request body up to `maxBytes`. Checks `content-length` before
 * touching the stream, then reads chunk by chunk and cancels the reader as soon
 * as accumulated bytes exceed `maxBytes`.
 */
export async function readBoundedRequestBody(
	request: BoundedBodyRequest,
	maxBytes: number,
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
		return { ok: true, buffer };
	}
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel().catch(() => {});
				return { ok: false, reason: "too_large" };
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return { ok: true, buffer: concatChunks(chunks, totalBytes) };
}
