export const DEFAULT_INITIAL_BACKOFF_MS = 1_000;

/**
 * Computes the next exponential backoff delay in milliseconds, starting from
 * `initialMs` and doubling up to `maxBackoffMs`.
 */
export function nextExponentialBackoffMs(
	currentBackoffMs: number,
	maxBackoffMs: number,
	initialMs = DEFAULT_INITIAL_BACKOFF_MS,
): number {
	const safeMax = Math.max(0, maxBackoffMs);
	const next = currentBackoffMs <= 0 ? initialMs : currentBackoffMs * 2;
	return Math.min(safeMax, next);
}
