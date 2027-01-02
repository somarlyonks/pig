export interface ScanCursor {
	state: number;
	bestStart: number;
	bestEnd: number;
	held: string;
}

interface TrieBuilder {
	depth: number[];
	matchLen: number[];
	singleChar: number[];
	singleNext: number[];
	edges: Array<Map<number, number> | null>;
}

interface FailureBuild {
	trie: TrieBuilder;
	rootAscii: Int32Array;
	fail: Int32Array;
	queue: Int32Array;
	tail: number;
}

function getOrCreateChild(trie: TrieBuilder, state: number, ch: number): number {
	const edgeMap = trie.edges[state]!;
	const existing =
		edgeMap !== null
			? edgeMap.get(ch)
			: trie.singleChar[state] === ch
				? trie.singleNext[state]!
				: undefined;
	if (existing !== undefined) return existing;

	const next = trie.depth.length;
	trie.depth.push(trie.depth[state]! + 1);
	trie.matchLen.push(0);
	trie.singleChar.push(-1);
	trie.singleNext.push(0);
	trie.edges.push(null);

	if (edgeMap !== null) {
		edgeMap.set(ch, next);
	} else if (trie.singleChar[state] === -1) {
		trie.singleChar[state] = ch;
		trie.singleNext[state] = next;
	} else {
		trie.edges[state] = new Map([[trie.singleChar[state]!, trie.singleNext[state]!], [ch, next]]);
		trie.singleChar[state] = -1;
		trie.singleNext[state] = 0;
	}
	return next;
}

function buildTrie(secrets: readonly string[]): TrieBuilder {
	const trie: TrieBuilder = { depth: [0], matchLen: [0], singleChar: [-1], singleNext: [0], edges: [null] };
	for (const secret of secrets) {
		let state = 0;
		for (let i = 0; i < secret.length; i += 1) {
			state = getOrCreateChild(trie, state, secret.charCodeAt(i));
		}
		trie.matchLen[state] = trie.depth[state]!;
	}
	return trie;
}

function lookupTrieEdge(ctx: FailureBuild, state: number, ch: number): number {
	const { trie, rootAscii } = ctx;
	if (state === 0) {
		if (ch < 128) return rootAscii[ch]!;
		if (trie.singleChar[0] === ch) return trie.singleNext[0]!;
		return trie.edges[0]?.get(ch) ?? 0;
	}
	if (trie.singleChar[state] === ch) return trie.singleNext[state]!;
	return trie.edges[state]?.get(ch) ?? -1;
}

function linkFailureEdge(ctx: FailureBuild, parentFail: number, ch: number, next: number): void {
	let f = parentFail;
	let target = lookupTrieEdge(ctx, f, ch);
	while (target === -1) {
		f = ctx.fail[f]!;
		target = lookupTrieEdge(ctx, f, ch);
	}
	ctx.fail[next] = target;
	if (ctx.trie.matchLen[next] === 0) ctx.trie.matchLen[next] = ctx.trie.matchLen[target]!;
	ctx.queue[ctx.tail++] = next;
}

function enqueueRootEdge(ctx: FailureBuild, ch: number, next: number): void {
	if (ch < 128) ctx.rootAscii[ch] = next;
	ctx.queue[ctx.tail++] = next;
}

function buildFailureLinks(trie: TrieBuilder): { rootAscii: Int32Array; fail: Int32Array } {
	const numStates = trie.depth.length;
	const ctx: FailureBuild = {
		trie,
		rootAscii: new Int32Array(128),
		fail: new Int32Array(numStates),
		queue: new Int32Array(numStates),
		tail: 0,
	};

	const rootEdges = trie.edges[0]!;
	if (rootEdges !== null) {
		for (const [ch, next] of rootEdges) enqueueRootEdge(ctx, ch, next);
	} else if (trie.singleChar[0] !== -1) {
		enqueueRootEdge(ctx, trie.singleChar[0]!, trie.singleNext[0]!);
	}

	let head = 0;
	while (head < ctx.tail) {
		const state = ctx.queue[head++]!;
		const parentFail = ctx.fail[state]!;
		const map = trie.edges[state]!;
		if (map !== null) {
			for (const [ch, next] of map) linkFailureEdge(ctx, parentFail, ch, next);
		} else if (trie.singleChar[state] !== -1) {
			linkFailureEdge(ctx, parentFail, trie.singleChar[state]!, trie.singleNext[state]!);
		}
	}

	return { rootAscii: ctx.rootAscii, fail: ctx.fail };
}

function sliceOutput(parts: string[] | null, text: string, emitPos: number, end: number): string {
	if (parts === null) {
		if (end === 0) return "";
		return end === text.length ? text : text.slice(0, end);
	}
	if (end > emitPos) parts.push(text.slice(emitPos, end));
	return parts.join("");
}

/**
 * Single-pass Aho-Corasick prefix automaton with leftmost-longest match
 * semantics. Uses an ASCII jump table at the root and inline single-child
 * transitions so normal non-matching throughput is O(text.length) with no
 * per-position slicing or RegExp alternation overhead.
 */
export class AhoCorasickAutomaton {
	private readonly depth: Int32Array;
	private readonly fail: Int32Array;
	private readonly matchLen: Int32Array;
	private readonly rootAscii: Int32Array;
	private readonly singleChar: Int32Array;
	private readonly singleNext: Int32Array;
	private readonly edges: Array<Map<number, number> | null>;
	private readonly replacement: string;

	private constructor(trie: TrieBuilder, rootAscii: Int32Array, fail: Int32Array, replacement: string) {
		this.depth = Int32Array.from(trie.depth);
		this.fail = fail;
		this.matchLen = Int32Array.from(trie.matchLen);
		this.rootAscii = rootAscii;
		this.singleChar = Int32Array.from(trie.singleChar);
		this.singleNext = Int32Array.from(trie.singleNext);
		this.edges = trie.edges;
		this.replacement = replacement;
	}

	static build(secrets: Iterable<string>, replacement = "[secret]"): AhoCorasickAutomaton | null {
		const list: string[] = [];
		for (const secret of secrets) {
			if (secret.length > 0) list.push(secret);
		}
		if (list.length === 0) return null;

		const trie = buildTrie(list);
		const { rootAscii, fail } = buildFailureLinks(trie);
		return new AhoCorasickAutomaton(trie, rootAscii, fail, replacement);
	}

	private transition(state: number, ch: number): number {
		while (state !== 0) {
			if (this.singleChar[state] === ch) return this.singleNext[state]!;
			const next = this.edges[state]?.get(ch);
			if (next !== undefined) return next;
			state = this.fail[state]!;
		}
		if (ch < 128) return this.rootAscii[ch]!;
		if (this.singleChar[0] === ch) return this.singleNext[0]!;
		return this.edges[0]?.get(ch) ?? 0;
	}

	private isMatchFinalized(state: number, pos: number, bestStart: number): boolean {
		return pos - this.depth[state]! > bestStart || (this.singleChar[state] === -1 && this.edges[state] === null);
	}

	private appendMatch(parts: string[] | null, text: string, emitPos: number, bestStart: number): string[] {
		const out = parts ?? [];
		if (bestStart > emitPos) out.push(text.slice(emitPos, bestStart));
		out.push(this.replacement);
		return out;
	}

	private updateCursor(cursor: ScanCursor, text: string, state: number, bestStart: number, bestEnd: number): number {
		const keep = this.depth[state]!;
		const safeEnd = text.length - keep;
		cursor.state = state;
		if (keep === 0) {
			cursor.held = "";
			cursor.bestStart = bestStart;
			cursor.bestEnd = bestEnd;
			return safeEnd;
		}
		cursor.held = safeEnd === 0 ? text : text.slice(safeEnd);
		cursor.bestStart = bestStart === -1 ? -1 : bestStart - safeEnd;
		cursor.bestEnd = bestStart === -1 ? -1 : bestEnd - safeEnd;
		return safeEnd;
	}

	mask(text: string): string {
		const len = text.length;
		const { rootAscii, singleChar, singleNext, matchLen } = this;
		let parts: string[] | null = null;
		let emitPos = 0;
		let state = 0;
		let bestStart = -1;
		let bestEnd = -1;

		for (let i = 0; i < len; ) {
			const ch = text.charCodeAt(i);
			if (state === 0 && ch < 128) state = rootAscii[ch]!;
			else if (singleChar[state] === ch) state = singleNext[state]!;
			else state = this.transition(state, ch);

			const pos = i + 1;
			const mLen = matchLen[state]!;
			if (mLen > 0) {
				const start = pos - mLen;
				if (bestStart === -1 || start <= bestStart) {
					bestStart = start;
					bestEnd = pos;
				}
			}

			if (bestStart !== -1 && (pos === len || this.isMatchFinalized(state, pos, bestStart))) {
				parts = this.appendMatch(parts, text, emitPos, bestStart);
				emitPos = bestEnd;
				i = bestEnd;
				state = 0;
				bestStart = -1;
				bestEnd = -1;
				continue;
			}
			i += 1;
		}
		return sliceOutput(parts, text, emitPos, len);
	}

	scanChunk(text: string, startIndex: number, cursor: ScanCursor): string {
		const len = text.length;
		const { rootAscii, singleChar, singleNext, matchLen } = this;
		let parts: string[] | null = null;
		let emitPos = 0;
		let state = cursor.state;
		let bestStart = cursor.bestStart;
		let bestEnd = cursor.bestEnd;

		for (let i = startIndex; i < len; ) {
			const ch = text.charCodeAt(i);
			if (state === 0 && ch < 128) state = rootAscii[ch]!;
			else if (singleChar[state] === ch) state = singleNext[state]!;
			else state = this.transition(state, ch);

			const pos = i + 1;
			const mLen = matchLen[state]!;
			if (mLen > 0) {
				const start = pos - mLen;
				if (bestStart === -1 || start <= bestStart) {
					bestStart = start;
					bestEnd = pos;
				}
			}

			if (bestStart !== -1 && this.isMatchFinalized(state, pos, bestStart)) {
				parts = this.appendMatch(parts, text, emitPos, bestStart);
				emitPos = bestEnd;
				i = bestEnd;
				state = 0;
				bestStart = -1;
				bestEnd = -1;
				continue;
			}
			i += 1;
		}
		const safeEnd = this.updateCursor(cursor, text, state, bestStart, bestEnd);
		return sliceOutput(parts, text, emitPos, safeEnd);
	}
}
