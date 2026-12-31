export type DiffFileStatus = "added" | "removed" | "modified" | "renamed" | "copied";

export interface DiffFile {
	path: string;
	leftLines: Set<number>;
	rightLines: Set<number>;
	status?: DiffFileStatus;
	additions?: number;
	deletions?: number;
}

export interface DiffChangedFile {
	filename: string;
	status: DiffFileStatus;
	additions: number;
	deletions: number;
}

export interface DiffIndex {
	files: Map<string, DiffFile>;
	additions: number;
	deletions: number;
	truncated: boolean;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const CHAR_CR = 13;
const CHAR_SPACE = 32;
const CHAR_PLUS = 43;
const CHAR_MINUS = 45;
const CHAR_AT = 64;
const CHAR_BACKSLASH = 92;
const CHAR_LOWER_D = 100;

const UTF8_ENCODER = new TextEncoder();

function unquoteGitPath(value: string): string {
	const trimmed = value.trim();
	if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) {
		return trimmed;
	}
	const inner = trimmed.slice(1, -1);
	return inner.replace(/\\(["\\])/g, "$1").replace(/\\([0-7]{3})/g, (_, octal: string) =>
		String.fromCharCode(Number.parseInt(octal, 8)),
	);
}

function stripPrefix(value: string): string {
	const path = unquoteGitPath(value);
	if (path.startsWith("a/") || path.startsWith("b/")) {
		return path.slice(2);
	}
	return path;
}

function pathFromHeader(line: string, prefix: "--- " | "+++ "): string | null {
	if (!line.startsWith(prefix)) {
		return null;
	}
	const raw = line.slice(prefix.length);
	if (raw === "/dev/null") {
		return null;
	}
	return stripPrefix(raw);
}

function pathFromDiffGitHeader(line: string): string | null {
	const quoted = /^diff --git "a\/((?:[^"\\]|\\.)+)" "b\/((?:[^"\\]|\\.)+)"$/.exec(line);
	if (quoted?.[2]) {
		return unquoteGitPath(`"${quoted[2]}"`);
	}
	const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
	if (match?.[2]) {
		return unquoteGitPath(match[2]);
	}
	return null;
}

export function parseDiff(diff: string, truncated = false): DiffIndex {
	const files = new Map<string, DiffFile>();
	let current: DiffFile | null = null;
	let pendingOldPath: string | null = null;
	let fallbackPath: string | null = null;
	let pendingStatus: DiffFileStatus | null = null;

	let inHunk = false;
	let leftRemaining = 0;
	let rightRemaining = 0;
	let leftLine = 0;
	let rightLine = 0;

	let additions = 0;
	let deletions = 0;

	const ensureFile = (path: string, status: DiffFileStatus | null = pendingStatus): DiffFile => {
		let file = files.get(path);
		if (!file) {
			file = {
				path,
				leftLines: new Set(),
				rightLines: new Set(),
				status: status ?? "modified",
				additions: 0,
				deletions: 0,
			};
			files.set(path, file);
		} else if (status && file.status === "modified") {
			file.status = status;
		}
		return file;
	};

	const finishCurrent = () => {
		if (!current && fallbackPath) {
			current = ensureFile(fallbackPath, pendingStatus);
		}
		if (current) {
			if (pendingStatus && current.status === "modified") {
				current.status = pendingStatus;
			}
			if (current.path !== fallbackPath) {
				const existing = files.get(fallbackPath ?? "");
				if (existing && existing !== current) {
					for (const line of existing.leftLines) current.leftLines.add(line);
					for (const line of existing.rightLines) current.rightLines.add(line);
					current.additions = (current.additions ?? 0) + (existing.additions ?? 0);
					current.deletions = (current.deletions ?? 0) + (existing.deletions ?? 0);
				}
			}
		}
		current = null;
		inHunk = false;
		fallbackPath = null;
		pendingOldPath = null;
		pendingStatus = null;
	};

	const len = diff.length;
	let pos = 0;

	while (true) {
		const newlineIndex = diff.indexOf("\n", pos);
		const rawEnd = newlineIndex === -1 ? len : newlineIndex;
		const lineEnd = rawEnd > pos && diff.charCodeAt(rawEnd - 1) === CHAR_CR ? rawEnd - 1 : rawEnd;
		const lineLen = lineEnd - pos;
		const firstChar = lineLen > 0 ? diff.charCodeAt(pos) : -1;

		if (inHunk && current) {
			if (lineLen === 0 || firstChar === CHAR_SPACE) {
				if (leftLine > 0) current.leftLines.add(leftLine);
				if (rightLine > 0) current.rightLines.add(rightLine);
				leftLine += 1;
				rightLine += 1;
				leftRemaining -= 1;
				rightRemaining -= 1;
				if (leftRemaining <= 0 && rightRemaining <= 0) {
					inHunk = false;
					leftRemaining = 0;
					rightRemaining = 0;
				}
				if (newlineIndex === -1) break;
				pos = newlineIndex + 1;
				continue;
			}
			if (
				firstChar === CHAR_PLUS &&
				!(
					lineLen >= 4 &&
					diff.charCodeAt(pos + 1) === CHAR_PLUS &&
					diff.charCodeAt(pos + 2) === CHAR_PLUS &&
					diff.charCodeAt(pos + 3) === CHAR_SPACE
				)
			) {
				if (rightLine > 0) current.rightLines.add(rightLine);
				rightLine += 1;
				rightRemaining -= 1;
				additions += 1;
				current.additions = (current.additions ?? 0) + 1;
				if (leftRemaining <= 0 && rightRemaining <= 0) {
					inHunk = false;
					leftRemaining = 0;
					rightRemaining = 0;
				}
				if (newlineIndex === -1) break;
				pos = newlineIndex + 1;
				continue;
			}
			if (
				firstChar === CHAR_MINUS &&
				!(
					lineLen >= 4 &&
					diff.charCodeAt(pos + 1) === CHAR_MINUS &&
					diff.charCodeAt(pos + 2) === CHAR_MINUS &&
					diff.charCodeAt(pos + 3) === CHAR_SPACE
				)
			) {
				if (leftLine > 0) current.leftLines.add(leftLine);
				leftLine += 1;
				leftRemaining -= 1;
				deletions += 1;
				current.deletions = (current.deletions ?? 0) + 1;
				if (leftRemaining <= 0 && rightRemaining <= 0) {
					inHunk = false;
					leftRemaining = 0;
					rightRemaining = 0;
				}
				if (newlineIndex === -1) break;
				pos = newlineIndex + 1;
				continue;
			}
			if (firstChar === CHAR_BACKSLASH && lineLen >= 12 && diff.startsWith("\\ No newline", pos)) {
				if (leftRemaining <= 0 && rightRemaining <= 0) {
					inHunk = false;
					leftRemaining = 0;
					rightRemaining = 0;
				}
				if (newlineIndex === -1) break;
				pos = newlineIndex + 1;
				continue;
			}
		}

		if (firstChar === CHAR_LOWER_D && lineLen >= 11 && diff.startsWith("diff --git ", pos)) {
			finishCurrent();
			fallbackPath = pathFromDiffGitHeader(diff.slice(pos, lineEnd));
		} else if (!inHunk && lineLen >= 14 && diff.startsWith("new file mode ", pos)) {
			pendingStatus = "added";
		} else if (!inHunk && lineLen >= 18 && diff.startsWith("deleted file mode ", pos)) {
			pendingStatus = "removed";
		} else if (!inHunk && lineLen >= 12 && diff.startsWith("rename from ", pos)) {
			pendingStatus = "renamed";
		} else if (!inHunk && lineLen >= 10 && diff.startsWith("rename to ", pos)) {
			pendingStatus = "renamed";
			fallbackPath = unquoteGitPath(diff.slice(pos + "rename to ".length, lineEnd));
		} else if (!inHunk && lineLen >= 10 && diff.startsWith("copy from ", pos)) {
			pendingStatus = "copied";
		} else if (!inHunk && lineLen >= 8 && diff.startsWith("copy to ", pos)) {
			pendingStatus = "copied";
			fallbackPath = unquoteGitPath(diff.slice(pos + "copy to ".length, lineEnd));
		} else if (firstChar === CHAR_MINUS && lineLen >= 4 && diff.startsWith("--- ", pos)) {
			const line = diff.slice(pos, lineEnd);
			const path = pathFromHeader(line, "--- ");
			pendingOldPath = path;
			if (path === null && pendingStatus === null) {
				pendingStatus = "added";
			}
			if (!line.includes("/dev/null")) {
				inHunk = false;
			}
		} else if (firstChar === CHAR_PLUS && lineLen >= 4 && diff.startsWith("+++ ", pos)) {
			const line = diff.slice(pos, lineEnd);
			const newPath = pathFromHeader(line, "+++ ");
			if (newPath === null && pendingStatus === null) {
				pendingStatus = "removed";
			}
			const resolved = newPath ?? pendingOldPath ?? fallbackPath;
			if (resolved) {
				current = ensureFile(resolved, pendingStatus);
				if (fallbackPath && fallbackPath !== resolved) {
					files.delete(fallbackPath);
					current.path = resolved;
				}
			}
			pendingOldPath = null;
			inHunk = false;
		} else if (firstChar === CHAR_AT) {
			const hunk = HUNK_HEADER.exec(diff.slice(pos, lineEnd));
			if (hunk) {
				const oldStart = Number(hunk[1] ?? 0);
				const oldCount = hunk[2] === undefined ? 1 : Number(hunk[2]);
				const newStart = Number(hunk[3] ?? 0);
				const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
				leftLine = oldStart;
				rightLine = newStart;
				leftRemaining = oldCount;
				rightRemaining = newCount;
				inHunk = leftRemaining > 0 || rightRemaining > 0;
				if (!current && fallbackPath) {
					current = ensureFile(fallbackPath, pendingStatus);
				}
			} else if (inHunk && current) {
				inHunk = false;
			}
		} else if (inHunk && current) {
			inHunk = false;
		}

		if (newlineIndex === -1) break;
		pos = newlineIndex + 1;
	}

	finishCurrent();
	return { files, additions, deletions, truncated };
}

export function extractChangedFiles(index: DiffIndex, maxFiles?: number): DiffChangedFile[] {
	const files: DiffChangedFile[] = [];
	for (const file of index.files.values()) {
		if (maxFiles !== undefined && files.length >= maxFiles) break;
		files.push({
			filename: file.path,
			status: file.status ?? "modified",
			additions: file.additions ?? 0,
			deletions: file.deletions ?? 0,
		});
	}
	return files;
}

export type ReviewSide = "LEFT" | "RIGHT";

export function isValidReviewLocation(
	index: DiffIndex,
	path: string,
	line: number,
	side: ReviewSide,
): boolean {
	if (!Number.isInteger(line) || line <= 0) {
		return false;
	}
	const file = index.files.get(path);
	if (!file) {
		return false;
	}
	return side === "LEFT" ? file.leftLines.has(line) : file.rightLines.has(line);
}

export function isSafeRepositoryPath(path: string): boolean {
	if (!path || path.startsWith("/") || path.includes("\0") || path.includes("\\")) {
		return false;
	}
	return !path.split("/").some((segment) => segment === ".." || segment === "" || segment === ".");
}

export function truncateDiff(
	diff: string,
	maxBytes: number,
): { text: string; truncated: boolean } {
	if (maxBytes <= 0) {
		return { text: "", truncated: maxBytes < 0 || diff.length > 0 };
	}
	if (diff.length * 3 <= maxBytes) {
		return { text: diff, truncated: false };
	}
	if (diff.length <= maxBytes && Buffer.byteLength(diff, "utf8") <= maxBytes) {
		return { text: diff, truncated: false };
	}
	const buffer = Buffer.allocUnsafe(maxBytes);
	const { written = 0 } = UTF8_ENCODER.encodeInto(diff, buffer);
	const cut = buffer.subarray(0, written);
	const lastNewline = cut.lastIndexOf(0x0a);
	const text = (lastNewline > 0 ? cut.subarray(0, lastNewline) : cut).toString("utf8");
	return { text, truncated: true };
}
