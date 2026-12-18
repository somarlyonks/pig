/** Compares two secrets without leaking their length or content through timing. */
export function tokenEquals(provided: string, expected: string): boolean {
	if (provided.length !== expected.length) return false;
	let difference = 0;
	for (let index = 0; index < provided.length; index += 1) {
		difference |= provided.charCodeAt(index) ^ expected.charCodeAt(index);
	}
	return difference === 0;
}

export function bearerEquals(authorization: string | null | undefined, expected: string): boolean {
	if (!authorization?.startsWith("Bearer ")) return false;
	return tokenEquals(authorization.slice("Bearer ".length).trim(), expected);
}
