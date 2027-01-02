interface Line { n: number; indent: number; text: string }

const NUM = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const LIT: Record<string, boolean | null> = {
	true: true, True: true, TRUE: true, false: false, False: false, FALSE: false,
	null: null, Null: null, NULL: null, "~": null,
};

function fail(msg: string, n: number): never { throw new Error(`${msg} (line ${n})`); }
const ws = (c: string | undefined) => c === " " || c === "\t";
const isSeq = (s: string) => s === "-" || s.startsWith("- ") || s.startsWith("-\t");

function scanQuote(s: string, start: number, n?: number): number {
	const q = s[start];
	for (let i = start + 1; i < s.length; i++) {
		if (q === '"' && s[i] === "\\") i++;
		else if (s[i] === q) {
			if (q === "'" && s[i + 1] === "'") i++;
			else return i;
		}
	}
	return n !== undefined ? fail("Unterminated quoted string", n) : s.length;
}

function stripComment(s: string): string {
	for (let i = 0; i < s.length; i++) {
		if ((s[i] === '"' || s[i] === "'") && (i === 0 || /[\s[,{]/.test(s[i - 1]!))) i = scanQuote(s, i);
		else if (s[i] === "#" && (i === 0 || ws(s[i - 1]))) return s.slice(0, i).trimEnd();
	}
	return s.trimEnd();
}

function parseQuoted(raw: string, n: number): string {
	if (scanQuote(raw, 0, n) !== raw.length - 1) fail("Unexpected trailing characters", n);
	if (raw[0] === "'") return raw.slice(1, -1).replace(/''/g, "'");
	try {
		const normalized = raw.replace(/\\(\\|0|x[0-9a-fA-F]{2})/g, (m, e: string) =>
			e === "\\" ? m : e === "0" ? "\\u0000" : `\\u00${e.slice(1)}`);
		return JSON.parse(normalized) as string;
	} catch {
		fail("Invalid double-quoted string escape", n);
	}
}

function isFlowQuoteStart(inner: string, itemStart: number, index: number, depth: number): boolean {
	const char = inner[index];
	if (char !== '"' && char !== "'") return false;
	if (depth === 0) return inner.slice(itemStart, index).trim() === "";
	return index === 0 || /[\s[,]/.test(inner[index - 1]!);
}

function pushFlowItem(items: unknown[], slice: string, isAtEnd: boolean, lineNumber: number): void {
	const token = slice.trim();
	if (!token) {
		if (isAtEnd && items.length > 0) return;
		fail("Empty flow item", lineNumber);
	}
	items.push(parseScalar(token, lineNumber));
}

function parseFlowSeq(raw: string, lineNumber: number): unknown[] {
	if (!raw.endsWith("]")) fail("Unclosed flow sequence", lineNumber);
	const inner = raw.slice(1, -1).trim();
	if (!inner) return [];
	const items: unknown[] = [];
	let itemStart = 0;
	let depth = 0;
	for (let index = 0; index < inner.length; index++) {
		const char = inner[index];
		if (isFlowQuoteStart(inner, itemStart, index, depth)) {
			index = scanQuote(inner, index, lineNumber);
		} else if (char === "[") {
			depth++;
		} else if (char === "]") {
			if (depth === 0) fail("Unexpected ']'", lineNumber);
			depth--;
		} else if (char === "," && depth === 0) {
			pushFlowItem(items, inner.slice(itemStart, index), false, lineNumber);
			itemStart = index + 1;
		}
	}
	if (depth > 0) fail("Unclosed flow sequence", lineNumber);
	pushFlowItem(items, inner.slice(itemStart), true, lineNumber);
	return items;
}

function parseScalar(raw: string, n: number): unknown {
	const v = raw.trim();
	if (!v) return null;
	const c = v[0];
	if (c === '"' || c === "'") return parseQuoted(v, n);
	if (c === "[") return parseFlowSeq(v, n);
	if (c === "{") return /^\{\s*\}$/.test(v) ? {} : fail("Unsupported or unclosed flow mapping", n);
	if (c === "|" || c === ">" || c === "&" || c === "*") fail("Unsupported YAML syntax", n);
	if (Object.hasOwn(LIT, v)) return LIT[v];
	if (NUM.test(v)) { const num = Number(v); if (Number.isFinite(num)) return num; }
	return v;
}

function splitEntry(t: string, n: number): [string, string] | null {
	if (t[0] === '"' || t[0] === "'") {
		const end = scanQuote(t, 0, n);
		const r = t.slice(end + 1).trimStart();
		return r[0] === ":" && (r.length === 1 || ws(r[1])) ? [parseQuoted(t.slice(0, end + 1), n), r.slice(1).trimStart()] : null;
	}
	for (let i = 0; i < t.length; i++) {
		if (t[i] === ":" && (i + 1 === t.length || ws(t[i + 1]))) {
			const k = t.slice(0, i).trim();
			return k ? [k, t.slice(i + 1).trimStart()] : fail("Empty mapping key", n);
		}
	}
	return null;
}

type DocumentMarker = "start" | "end" | null;

function splitNormalizedLines(input: string): string[] {
	const withoutBom = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
	return withoutBom.replace(/\r\n?/g, "\n").split("\n");
}

function measureIndent(rawLine: string, lineNumber: number): number {
	let indent = 0;
	while (ws(rawLine[indent])) {
		if (rawLine[indent] === "\t") fail("Tab indentation not allowed", lineNumber);
		indent++;
	}
	return indent;
}

function getDocumentMarker(indent: number, text: string): DocumentMarker {
	if (indent !== 0) return null;
	if (text === "---") return "start";
	if (text === "...") return "end";
	return null;
}

function preprocess(input: string): Line[] {
	const rawLines = splitNormalizedLines(input);
	const lines: Line[] = [];
	let started = false;
	let ended = false;
	for (let index = 0; index < rawLines.length; index++) {
		const rawLine = rawLines[index] ?? "";
		const lineNumber = index + 1;
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		if (ended) fail("Multiple YAML documents unsupported", lineNumber);
		const indent = measureIndent(rawLine, lineNumber);
		const text = stripComment(rawLine.slice(indent));
		if (!text) continue;
		const marker = getDocumentMarker(indent, text);
		if (marker === "start") {
			if (started) fail("Multiple YAML documents unsupported", lineNumber);
			started = true;
			continue;
		}
		if (marker === "end") {
			ended = true;
			continue;
		}
		started = true;
		lines.push({ n: lineNumber, indent, text });
	}
	return lines;
}

function parseEntryValue(
	lines: Line[],
	nextIndex: number,
	indent: number,
	inlineValue: string,
	lineNumber: number,
	allowAlignedSequence: boolean,
): [unknown, number] {
	const nextLine = lines[nextIndex];
	if (inlineValue) {
		const value = parseScalar(inlineValue, lineNumber);
		if (nextLine && nextLine.indent > indent) {
			fail("Unexpected indentation", nextLine.n);
		}
		return [value, nextIndex];
	}
	if (!nextLine) return [null, nextIndex];
	const isNestedBlock =
		nextLine.indent > indent || (allowAlignedSequence && nextLine.indent === indent && isSeq(nextLine.text));
	return isNestedBlock ? parseBlock(lines, nextIndex, nextLine.indent) : [null, nextIndex];
}

function parseBlockSequence(lines: Line[], startIndex: number, indent: number): [unknown[], number] {
	const items: unknown[] = [];
	let index = startIndex;
	while (index < lines.length && lines[index]!.indent >= indent && isSeq(lines[index]!.text)) {
		const line = lines[index++]!;
		if (line.indent > indent) fail("Unexpected indentation", line.n);
		const inlineValue = line.text.slice(1).trimStart();
		const [value, nextIndex] = parseEntryValue(lines, index, indent, inlineValue, line.n, false);
		items.push(value);
		index = nextIndex;
	}
	return [items, index];
}

function setMappingProperty(target: Record<string, unknown>, key: string, value: unknown): void {
	if (key === "__proto__") {
		Object.defineProperty(target, "__proto__", {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	} else {
		target[key] = value;
	}
}

function parseBlockMapping(lines: Line[], startIndex: number, indent: number): [Record<string, unknown>, number] {
	const result: Record<string, unknown> = {};
	let index = startIndex;
	while (index < lines.length && lines[index]!.indent >= indent) {
		const line = lines[index++]!;
		if (line.indent > indent) fail("Unexpected indentation", line.n);
		if (isSeq(line.text)) fail("Unexpected sequence item", line.n);
		const entry = splitEntry(line.text, line.n) ?? fail("Invalid mapping entry", line.n);
		const [value, nextIndex] = parseEntryValue(lines, index, indent, entry[1], line.n, true);
		setMappingProperty(result, entry[0], value);
		index = nextIndex;
	}
	return [result, index];
}

function parseBlock(lines: Line[], index: number, indent: number): [unknown, number] {
	const first = lines[index]!;
	if (isSeq(first.text)) return parseBlockSequence(lines, index, indent);
	if (!splitEntry(first.text, first.n)) return [parseScalar(first.text, first.n), index + 1];
	return parseBlockMapping(lines, index, indent);
}

export function parseYamlSubset(input: string): unknown {
	const lines = preprocess(input);
	if (!lines.length) return null;
	const [value, next] = parseBlock(lines, 0, lines[0]!.indent);
	if (next < lines.length) fail("Unexpected content", lines[next]!.n);
	return value;
}
