/**
 * Shared bounded descending-ID summary index operations for durable session/repo
 * index documents (`RepoJobIndexDoc` and `IlinkTurnIndexDoc`).
 */

export interface BoundedSummaryIndexDoc<E extends { id: string }> {
	initialized: boolean;
	entries: E[];
}

export function compareDescendingNumericId(a: { id: string }, b: { id: string }): number {
	return Number(b.id) - Number(a.id);
}

export function insertDescendingBounded<E extends { id: string }>(
	entries: E[],
	next: E,
	maxEntries: number,
): void {
	const existingIndex = entries.findIndex((item) => item.id === next.id);
	if (existingIndex >= 0) {
		entries[existingIndex] = next;
		return;
	}
	const nextId = Number(next.id);
	if (entries.length >= maxEntries) {
		const oldest = entries[entries.length - 1];
		if (oldest && nextId < Number(oldest.id)) {
			return;
		}
	}
	let insertAt = entries.findIndex((item) => Number(item.id) < nextId);
	if (insertAt < 0) insertAt = entries.length;
	entries.splice(insertAt, 0, next);
	if (entries.length > maxEntries) {
		entries.splice(maxEntries);
	}
}

export function upsertBoundedIndex<E extends { id: string }>(
	index: BoundedSummaryIndexDoc<E>,
	entry: E,
	maxEntries: number,
	clone: (entry: E) => E,
	options?: { markInitialized?: boolean },
): void {
	if (options?.markInitialized) {
		index.initialized = true;
	}
	insertDescendingBounded(index.entries, clone(entry), maxEntries);
}

export function patchBoundedIndex<
	E extends { id: string },
	P extends { [K in keyof P]: K extends keyof E ? E[K] | undefined : never },
>(
	index: BoundedSummaryIndexDoc<E>,
	id: string,
	patch: P,
	maxEntries: number,
	clone: (entry: E) => E,
	fallback?: () => E,
): void {
	const existing = index.entries.find((item) => item.id === id);
	if (existing) {
		const target = existing as Record<string, unknown>;
		for (const [key, value] of Object.entries(patch)) {
			if (value === undefined) continue;
			target[key] =
				value !== null && typeof value === "object" && !Array.isArray(value)
					? { ...(value as Record<string, unknown>) }
					: value;
		}
		return;
	}
	if (fallback) {
		insertDescendingBounded(index.entries, clone({ ...fallback(), ...patch, id }), maxEntries);
	}
}

export function backfillBoundedIndex<E extends { id: string; status: S }, S>(
	index: BoundedSummaryIndexDoc<E>,
	entries: readonly E[],
	maxEntries: number,
	clone: (entry: E) => E,
	isTerminal: (status: S) => boolean,
): E[] {
	if (index.initialized) {
		return index.entries.map(clone);
	}
	const merged = new Map<string, E>();
	for (const existing of index.entries) {
		merged.set(existing.id, clone(existing));
	}
	for (const entry of entries) {
		const existing = merged.get(entry.id);
		if (!existing || (!isTerminal(existing.status) && isTerminal(entry.status))) {
			merged.set(entry.id, clone(entry));
		}
	}
	const sorted = [...merged.values()].sort(compareDescendingNumericId).slice(0, maxEntries);
	index.entries = sorted;
	index.initialized = true;
	return sorted;
}
