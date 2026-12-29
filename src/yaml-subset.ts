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

function parseFlowSeq(raw: string, n: number): unknown[] {
	if (!raw.endsWith("]")) fail("Unclosed flow sequence", n);
	const inner = raw.slice(1, -1).trim();
	if (!inner) return [];
	const out: unknown[] = [];
	for (let i = 0, s = 0, d = 0; i <= inner.length; i++) {
		const c = inner[i];
		if ((c === '"' || c === "'") && (!d ? inner.slice(s, i).trim() === "" : i === 0 || /[\s[,]/.test(inner[i - 1]!))) i = scanQuote(inner, i, n);
		else if (c === "[") d++;
		else if (c === "]") { if (!d) fail("Unexpected ']'", n); d--; }
		else if ((c === "," && !d) || i === inner.length) {
			if (i === inner.length && d) fail("Unclosed flow sequence", n);
			const tok = inner.slice(s, i).trim();
			if (!tok) { if (i === inner.length && out.length) break; fail("Empty flow item", n); }
			out.push(parseScalar(tok, n));
			s = i + 1;
		}
	}
	return out;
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

function preprocess(input: string): Line[] {
	const rawLines = (input.charCodeAt(0) === 0xfeff ? input.slice(1) : input).replace(/\r\n?/g, "\n").split("\n");
	const lines: Line[] = [];
	let started = false, ended = false;
	for (let i = 0; i < rawLines.length; i++) {
		const raw = rawLines[i] ?? "", n = i + 1;
		if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
		if (ended) fail("Multiple YAML documents unsupported", n);
		let indent = 0;
		while (ws(raw[indent])) { if (raw[indent] === "\t") fail("Tab indentation not allowed", n); indent++; }
		const text = stripComment(raw.slice(indent));
		if (!text) continue;
		if (!indent && text === "---") { if (started) fail("Multiple YAML documents unsupported", n); started = true; continue; }
		if (!indent && text === "...") { ended = true; continue; }
		started = true;
		lines.push({ n, indent, text });
	}
	return lines;
}

function parseBlock(lines: Line[], i: number, indent: number): [unknown, number] {
	const first = lines[i]!;
	if (isSeq(first.text)) {
		const out: unknown[] = [];
		while (i < lines.length && lines[i]!.indent >= indent && isSeq(lines[i]!.text)) {
			const l = lines[i++]!;
			if (l.indent > indent) fail("Unexpected indentation", l.n);
			const item = l.text.slice(1).trimStart();
			let val: unknown = null;
			if (item) {
				val = parseScalar(item, l.n);
				if (lines[i] && lines[i]!.indent > indent) fail("Unexpected indentation", lines[i]!.n);
			} else if (lines[i] && lines[i]!.indent > indent) [val, i] = parseBlock(lines, i, lines[i]!.indent);
			out.push(val);
		}
		return [out, i];
	}
	if (!splitEntry(first.text, first.n)) return [parseScalar(first.text, first.n), i + 1];
	const out: Record<string, unknown> = {};
	while (i < lines.length && lines[i]!.indent >= indent) {
		const l = lines[i++]!;
		if (l.indent > indent) fail("Unexpected indentation", l.n);
		if (isSeq(l.text)) fail("Unexpected sequence item", l.n);
		const e = splitEntry(l.text, l.n) ?? fail("Invalid mapping entry", l.n);
		const vt = e[1];
		let val: unknown = null;
		if (vt) {
			val = parseScalar(vt, l.n);
			if (lines[i] && lines[i]!.indent > indent) fail("Unexpected indentation", lines[i]!.n);
		} else if (lines[i] && (lines[i]!.indent > indent || (lines[i]!.indent === indent && isSeq(lines[i]!.text)))) {
			[val, i] = parseBlock(lines, i, lines[i]!.indent);
		}
		if (e[0] === "__proto__") Object.defineProperty(out, "__proto__", { value: val, enumerable: true, writable: true, configurable: true });
		else out[e[0]] = val;
	}
	return [out, i];
}

export function parseYamlSubset(input: string): unknown {
	const lines = preprocess(input);
	if (!lines.length) return null;
	const [value, next] = parseBlock(lines, 0, lines[0]!.indent);
	if (next < lines.length) fail("Unexpected content", lines[next]!.n);
	return value;
}
