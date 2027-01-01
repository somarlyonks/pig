import { abortError } from "../abort-error.ts";
import { errorMessage } from "../error-text.ts";
import { asRecord } from "../json.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRY_DELAY_MS = 5_000;

export interface HttpTransport {
	fetchImpl: typeof fetch;
	sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface HttpEndpointConfig {
	label: string;
	baseUrl: string;
	headers: Record<string, string>;
	maxAttempts: number;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError(signal!));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function retryDelayMs(response: Response, attempt: number): number {
	const raw = response.headers.get("retry-after")?.trim();
	if (raw) {
		const ms = /^\d+(?:\.\d+)?$/.test(raw)
			? Number(raw) * 1_000
			: Date.parse(raw) - Date.now();
		if (Number.isFinite(ms)) {
			return Math.min(Math.max(ms, 0), MAX_RETRY_DELAY_MS);
		}
	}
	return 500 * 2 ** attempt;
}

export function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 429 || status >= 500;
}

export function extractErrorDetail(text: string, statusText: string): string {
	const trimmed = text.trim();
	if (trimmed !== "") {
		try {
			const record = asRecord(JSON.parse(trimmed));
			if (record) {
				const topMessage = asString(record.message);
				if (topMessage) return topMessage.slice(0, 300);
				const nestedError = asRecord(record.error);
				const nested = asString(nestedError?.message);
				if (nested) return nested.slice(0, 300);
				const stringError = asString(record.error);
				if (stringError) return stringError.slice(0, 300);
			}
		} catch {
			// Fall through to raw body snippet.
		}
		return trimmed.slice(0, 300);
	}
	return statusText || "unknown error";
}

export function parseJsonRecord(
	text: string,
	label: string,
	path: string,
): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`${label} ${path} returned non-JSON`);
	}
	const record = asRecord(parsed);
	if (!record) {
		throw new Error(`${label} ${path} returned unexpected JSON`);
	}
	return record;
}

export async function postJson(
	transport: HttpTransport,
	endpoint: HttpEndpointConfig,
	path: string,
	body: Record<string, unknown>,
	signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
	const { fetchImpl, sleepImpl } = transport;
	const { label, baseUrl, headers, maxAttempts } = endpoint;
	const serializedBody = JSON.stringify(body);

	for (let attempt = 0; ; attempt += 1) {
		if (signal?.aborted) throw abortError(signal);
		const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
		const canRetry = attempt + 1 < maxAttempts;

		let response: Response;
		try {
			response = await fetchImpl(`${baseUrl}${path}`, {
				method: "POST",
				headers: {
					...headers,
					"content-type": "application/json",
				},
				body: serializedBody,
				signal: requestSignal,
			});
		} catch (error) {
			if (signal?.aborted) throw error;
			if (canRetry) {
				await sleepImpl(500 * 2 ** attempt, signal);
				continue;
			}
			throw new Error(`${label} ${path} request failed: ${errorMessage(error)}`);
		}

		if (response.ok) {
			return parseJsonRecord(await response.text(), label, path);
		}

		if (canRetry && isRetryableStatus(response.status)) {
			await response.body?.cancel().catch(() => {});
			await sleepImpl(retryDelayMs(response, attempt), signal);
			continue;
		}

		const text = await response.text().catch(() => "");
		const detail = extractErrorDetail(text, response.statusText);
		throw new Error(`${label} ${path} returned ${response.status}: ${detail}`);
	}
}
