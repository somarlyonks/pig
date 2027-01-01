import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";

export const SEARCH_TIMEOUT_MS = 15_000;
export const SEARCH_STDERR_MAX_BYTES = 4 * 1024;
export const SEARCH_SIGKILL_GRACE_MS = 500;

export async function pathExists(targetPath: string): Promise<boolean> {
	try {
		await access(targetPath);
		return true;
	} catch {
		return false;
	}
}

export async function findBinary(name: string, pathEnv: string): Promise<string | null> {
	for (const dir of pathEnv.split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, name);
		if (await pathExists(candidate)) return candidate;
	}
	return null;
}

let cachedPath: string | undefined;
const binaryCache = new Map<string, Promise<string | null>>();

export function findCachedBinary(...names: string[]): Promise<string | null> {
	const currentPath = process.env.PATH ?? "";
	if (cachedPath !== currentPath) {
		cachedPath = currentPath;
		binaryCache.clear();
	}
	const key = names[0]!;
	let lookup = binaryCache.get(key);
	if (lookup === undefined) {
		lookup = (async () => {
			for (const name of names) {
				const found = await findBinary(name, currentPath);
				if (found) return found;
			}
			return null;
		})();
		binaryCache.set(key, lookup);
	}
	return lookup;
}

export const rgPath = () => findCachedBinary("rg");
export const fdPath = () => findCachedBinary("fd", "fdfind");
export const gitPath = () => findCachedBinary("git");
