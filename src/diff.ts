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

interface DiffParserState {
	files: Map<string, DiffFile>;
	current: DiffFile | null;
	pendingOldPath: string | null;
	fallbackPath: string | null;
	pendingStatus: DiffFileStatus | null;
	inHunk: boolean;
	leftRemaining: number;
	rightRemaining: number;
	leftLine: number;
	rightLine: number;
	additions: number;
	deletions: number;
}

function createParserState(): DiffParserState {
	return {
		files: new Map<string, DiffFile>(),
		current: null,
		pendingOldPath: null,
		fallbackPath: null,
		pendingStatus: null,
		inHunk: false,
		leftRemaining: 0,
		rightRemaining: 0,
		leftLine: 0,
		rightLine: 0,
		additions: 0,
		deletions: 0,
	};
}

function hasFileHeaderPrefix(
	diff: string,
	pos: number,
	lineLen: number,
	prefix: "--- " | "+++ ",
): boolean {
	return lineLen >= 4 && diff.startsWith(prefix, pos);
}

function ensureFile(
	state: DiffParserState,
	path: string,
	status: DiffFileStatus | null = state.pendingStatus,
): DiffFile {
	let file = state.files.get(path);
	if (!file) {
		file = {
			path,
			leftLines: new Set(),
			rightLines: new Set(),
			status: status ?? "modified",
			additions: 0,
			deletions: 0,
		};
		state.files.set(path, file);
	} else if (status && file.status === "modified") {
		file.status = status;
	}
	return file;
}

function finishCurrent(state: DiffParserState): void {
	if (!state.current && state.fallbackPath) {
		state.current = ensureFile(state, state.fallbackPath, state.pendingStatus);
	}
	if (state.current && state.pendingStatus && state.current.status === "modified") {
		state.current.status = state.pendingStatus;
	}
	state.current = null;
	state.inHunk = false;
	state.fallbackPath = null;
	state.pendingOldPath = null;
	state.pendingStatus = null;
}

function recordContextLine(state: DiffParserState, current: DiffFile): void {
	if (state.leftLine > 0) current.leftLines.add(state.leftLine);
	if (state.rightLine > 0) current.rightLines.add(state.rightLine);
	state.leftLine += 1;
	state.rightLine += 1;
	state.leftRemaining -= 1;
	state.rightRemaining -= 1;
}

function recordAddedLine(state: DiffParserState, current: DiffFile): void {
	if (state.rightLine > 0) current.rightLines.add(state.rightLine);
	state.rightLine += 1;
	state.rightRemaining -= 1;
	state.additions += 1;
	current.additions = (current.additions ?? 0) + 1;
}

function recordDeletedLine(state: DiffParserState, current: DiffFile): void {
	if (state.leftLine > 0) current.leftLines.add(state.leftLine);
	state.leftLine += 1;
	state.leftRemaining -= 1;
	state.deletions += 1;
	current.deletions = (current.deletions ?? 0) + 1;
}

function consumeHunkLine(
	state: DiffParserState,
	current: DiffFile,
	diff: string,
	pos: number,
	lineLen: number,
	firstChar: number,
): boolean {
	if (lineLen === 0 || firstChar === CHAR_SPACE) {
		recordContextLine(state, current);
	} else if (firstChar === CHAR_PLUS && !hasFileHeaderPrefix(diff, pos, lineLen, "+++ ")) {
		recordAddedLine(state, current);
	} else if (firstChar === CHAR_MINUS && !hasFileHeaderPrefix(diff, pos, lineLen, "--- ")) {
		recordDeletedLine(state, current);
	} else if (
		firstChar === CHAR_BACKSLASH &&
		lineLen >= 12 &&
		diff.startsWith("\\ No newline", pos)
	) {
		// Marker line does not advance hunk counters.
	} else {
		return false;
	}

	if (state.leftRemaining <= 0 && state.rightRemaining <= 0) {
		state.inHunk = false;
		state.leftRemaining = 0;
		state.rightRemaining = 0;
	}
	return true;
}

function handleDiffGitHeader(state: DiffParserState, line: string): void {
	finishCurrent(state);
	state.fallbackPath = pathFromDiffGitHeader(line);
}

function handleFileMetadataLine(
	state: DiffParserState,
	diff: string,
	pos: number,
	lineEnd: number,
): boolean {
	if (diff.startsWith("new file mode ", pos)) {
		state.pendingStatus = "added";
		return true;
	}
	if (diff.startsWith("deleted file mode ", pos)) {
		state.pendingStatus = "removed";
		return true;
	}
	if (diff.startsWith("rename from ", pos)) {
		state.pendingStatus = "renamed";
		return true;
	}
	if (diff.startsWith("rename to ", pos)) {
		state.pendingStatus = "renamed";
		state.fallbackPath = unquoteGitPath(diff.slice(pos + "rename to ".length, lineEnd));
		return true;
	}
	if (diff.startsWith("copy from ", pos)) {
		state.pendingStatus = "copied";
		return true;
	}
	if (diff.startsWith("copy to ", pos)) {
		state.pendingStatus = "copied";
		state.fallbackPath = unquoteGitPath(diff.slice(pos + "copy to ".length, lineEnd));
		return true;
	}
	return false;
}

function handleOldFileHeader(state: DiffParserState, line: string): void {
	const path = pathFromHeader(line, "--- ");
	state.pendingOldPath = path;
	if (path === null && state.pendingStatus === null) {
		state.pendingStatus = "added";
	}
	if (!line.includes("/dev/null")) {
		state.inHunk = false;
	}
}

function handleNewFileHeader(state: DiffParserState, line: string): void {
	const newPath = pathFromHeader(line, "+++ ");
	if (newPath === null && state.pendingStatus === null) {
		state.pendingStatus = "removed";
	}
	const resolved = newPath ?? state.pendingOldPath ?? state.fallbackPath;
	if (resolved) {
		state.current = ensureFile(state, resolved, state.pendingStatus);
		if (state.fallbackPath && state.fallbackPath !== resolved) {
			state.files.delete(state.fallbackPath);
			state.current.path = resolved;
		}
	}
	state.pendingOldPath = null;
	state.inHunk = false;
}

function handleHunkHeader(state: DiffParserState, line: string): void {
	const hunk = HUNK_HEADER.exec(line);
	if (!hunk) {
		if (state.inHunk && state.current) {
			state.inHunk = false;
		}
		return;
	}
	const oldStart = Number(hunk[1] ?? 0);
	const oldCount = hunk[2] === undefined ? 1 : Number(hunk[2]);
	const newStart = Number(hunk[3] ?? 0);
	const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
	state.leftLine = oldStart;
	state.rightLine = newStart;
	state.leftRemaining = oldCount;
	state.rightRemaining = newCount;
	state.inHunk = state.leftRemaining > 0 || state.rightRemaining > 0;
	if (!state.current && state.fallbackPath) {
		state.current = ensureFile(state, state.fallbackPath, state.pendingStatus);
	}
}

function dispatchHeaderLine(
	state: DiffParserState,
	diff: string,
	pos: number,
	lineEnd: number,
	lineLen: number,
	firstChar: number,
): void {
	if (firstChar === CHAR_LOWER_D && lineLen >= 11 && diff.startsWith("diff --git ", pos)) {
		handleDiffGitHeader(state, diff.slice(pos, lineEnd));
		return;
	}
	if (!state.inHunk && handleFileMetadataLine(state, diff, pos, lineEnd)) {
		return;
	}
	if (firstChar === CHAR_MINUS && hasFileHeaderPrefix(diff, pos, lineLen, "--- ")) {
		handleOldFileHeader(state, diff.slice(pos, lineEnd));
		return;
	}
	if (firstChar === CHAR_PLUS && hasFileHeaderPrefix(diff, pos, lineLen, "+++ ")) {
		handleNewFileHeader(state, diff.slice(pos, lineEnd));
		return;
	}
	if (firstChar === CHAR_AT) {
		handleHunkHeader(state, diff.slice(pos, lineEnd));
		return;
	}
	if (state.inHunk && state.current) {
		state.inHunk = false;
	}
}

export function parseDiff(diff: string, truncated = false): DiffIndex {
	const state = createParserState();
	const len = diff.length;
	let pos = 0;

	while (true) {
		const newlineIndex = diff.indexOf("\n", pos);
		const rawEnd = newlineIndex === -1 ? len : newlineIndex;
		const lineEnd = rawEnd > pos && diff.charCodeAt(rawEnd - 1) === CHAR_CR ? rawEnd - 1 : rawEnd;
		const lineLen = lineEnd - pos;
		const firstChar = lineLen > 0 ? diff.charCodeAt(pos) : -1;

		const handled =
			state.inHunk &&
			state.current !== null &&
			consumeHunkLine(state, state.current, diff, pos, lineLen, firstChar);

		if (!handled) {
			dispatchHeaderLine(state, diff, pos, lineEnd, lineLen, firstChar);
		}

		if (newlineIndex === -1) break;
		pos = newlineIndex + 1;
	}

	finishCurrent(state);
	return {
		files: state.files,
		additions: state.additions,
		deletions: state.deletions,
		truncated,
	};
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
	if (!(maxBytes > 0)) {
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
