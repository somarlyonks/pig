/** Narrows an unknown value to a plain JSON object, the shape every parsed payload starts from. */
export function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function readString(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

export function readNumber(record: Record<string, unknown>, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" ? value : undefined;
}

export function readStringArray(record: Record<string, unknown>, key: string): string[] | undefined {
	const value = record[key];
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: undefined;
}

export function readEnum<T extends string>(
	record: Record<string, unknown>,
	key: string,
	allowed: readonly T[],
): T | undefined {
	const value = record[key];
	return typeof value === "string" && (allowed as readonly string[]).includes(value)
		? (value as T)
		: undefined;
}
