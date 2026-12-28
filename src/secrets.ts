import { hook, ToolTask } from "@earendil-works/pi-durable";

export const SECRET_MASK = "[secret]";
const MIN_SECRET_LENGTH = 8;

/**
 * Env keys whose values name or configure a resource rather than unlock it.
 * Excluded when scanning process/host environments to avoid masking normal output.
 */
const NAMING_KEY =
	/(?:^|_)(?:NAME|USER|USERNAME|LOGIN|EMAIL|URL|URI|HOST|PORT|REGION|DOMAIN|ENDPOINT|DIR|PATH|FILE|SLUG|REPOS|ACTORS|MODEL|THINKING|PREFIX|TRANSPORT|LEVEL|MODE|ENV|HOME|SHELL|TERM|LANG|LC_ALL|TZ|PWD|CI|(?:CLIENT|APP|ACCOUNT|TENANT|PROJECT|ORG|USER|INSTALLATION)?_?ID)$/i;

const SECRET_KEY =
	/(?:^|_)(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH|APIKEY|PRIVATE_KEY|COOKIE|SESSION)(?:$|_)/i;

function isMaskableSecret(value: string): boolean {
	const trimmed = value.trim();
	return trimmed.length >= MIN_SECRET_LENGTH && new Set(trimmed).size >= 4;
}

interface ScanCursor {
	state: number;
	bestStart: number;
	bestEnd: number;
	held: string;
}

/**
 * Single-pass Aho-Corasick prefix automaton with leftmost-longest match
 * semantics. Uses an ASCII jump table at the root and inline single-child
 * transitions so normal non-matching throughput is O(text.length) with no
 * per-position slicing or RegExp alternation overhead.
 */
class AhoCorasickAutomaton {
	private readonly depth: Int32Array;
	private readonly fail: Int32Array;
	private readonly matchLen: Int32Array;
	private readonly rootAscii: Int32Array;
	private readonly rootNonAscii: Map<number, number> | null;
	private readonly singleChar: Int32Array;
	private readonly singleNext: Int32Array;
	private readonly edges: Array<Map<number, number> | null>;
	private readonly hotAscii: Int32Array;
	private readonly numHotStates: number;

	private constructor(
		depth: Int32Array,
		fail: Int32Array,
		matchLen: Int32Array,
		rootAscii: Int32Array,
		rootNonAscii: Map<number, number> | null,
		singleChar: Int32Array,
		singleNext: Int32Array,
		edges: Array<Map<number, number> | null>,
		hotAscii: Int32Array,
		numHotStates: number,
	) {
		this.depth = depth;
		this.fail = fail;
		this.matchLen = matchLen;
		this.rootAscii = rootAscii;
		this.rootNonAscii = rootNonAscii;
		this.singleChar = singleChar;
		this.singleNext = singleNext;
		this.edges = edges;
		this.hotAscii = hotAscii;
		this.numHotStates = numHotStates;
	}

	static build(secrets: Iterable<string>): AhoCorasickAutomaton | null {
		const list: string[] = [];
		for (const secret of secrets) {
			if (secret.length > 0) list.push(secret);
		}
		if (list.length === 0) return null;

		const depth: number[] = [0];
		const matchLen: number[] = [0];
		const singleChar: number[] = [-1];
		const singleNext: number[] = [0];
		const edges: Array<Map<number, number> | null> = [null];

		const getOrCreateChild = (state: number, ch: number): number => {
			let next: number | undefined;
			const edgeMap = edges[state]!;
			if (edgeMap !== null) {
				next = edgeMap.get(ch);
			} else if (singleChar[state] === ch) {
				next = singleNext[state]!;
			}
			if (next !== undefined) return next;

			next = depth.length;
			depth.push(depth[state]! + 1);
			matchLen.push(0);
			singleChar.push(-1);
			singleNext.push(0);
			edges.push(null);
			if (edgeMap !== null) {
				edgeMap.set(ch, next);
			} else if (singleChar[state] === -1) {
				singleChar[state] = ch;
				singleNext[state] = next;
			} else {
				const map = new Map<number, number>([
					[singleChar[state]!, singleNext[state]!],
					[ch, next],
				]);
				edges[state] = map;
				singleChar[state] = -1;
				singleNext[state] = 0;
			}
			return next;
		};

		// Allocate all ASCII depth-1 states contiguously right after root (0) so
		// hotAscii can serve both depth-0 and depth-1 transitions in one lookup.
		for (const secret of list) {
			const first = secret.charCodeAt(0);
			if (first < 128) getOrCreateChild(0, first);
		}
		const depth1AsciiEnd = depth.length;

		for (const secret of list) {
			let state = 0;
			for (let i = 0; i < secret.length; i += 1) {
				state = getOrCreateChild(state, secret.charCodeAt(i));
			}
			matchLen[state] = depth[state]!;
		}

		const numStates = depth.length;
		const rootAscii = new Int32Array(128);
		let rootNonAscii: Map<number, number> | null = null;
		const fail = new Int32Array(numStates);
		const queue = new Int32Array(numStates);
		let head = 0;
		let tail = 0;

		const enqueueRootEdge = (ch: number, next: number) => {
			if (ch < 128) {
				rootAscii[ch] = next;
			} else {
				if (rootNonAscii === null) rootNonAscii = new Map<number, number>();
				rootNonAscii.set(ch, next);
			}
			queue[tail] = next;
			tail += 1;
		};

		const rootEdges = edges[0]!;
		if (rootEdges !== null) {
			for (const [ch, next] of rootEdges) enqueueRootEdge(ch, next);
		} else if (singleChar[0] !== -1) {
			enqueueRootEdge(singleChar[0]!, singleNext[0]!);
		}

		const lookup = (state: number, ch: number): number => {
			if (state === 0) {
				return ch < 128 ? rootAscii[ch]! : (rootNonAscii?.get(ch) ?? 0);
			}
			if (singleChar[state] === ch) return singleNext[state]!;
			const map = edges[state]!;
			if (map !== null) {
				const found = map.get(ch);
				if (found !== undefined) return found;
			}
			return -1;
		};

		const linkChild = (parentFail: number, ch: number, next: number) => {
			let f = parentFail;
			let target = lookup(f, ch);
			while (target === -1) {
				f = fail[f]!;
				target = lookup(f, ch);
			}
			fail[next] = target;
			if (matchLen[next] === 0) {
				matchLen[next] = matchLen[target]!;
			}
			queue[tail] = next;
			tail += 1;
		};

		while (head < tail) {
			const state = queue[head]!;
			head += 1;
			const parentFail = fail[state]!;
			const map = edges[state]!;
			if (map !== null) {
				for (const [ch, next] of map) linkChild(parentFail, ch, next);
			} else if (singleChar[state] !== -1) {
				linkChild(parentFail, singleChar[state]!, singleNext[state]!);
			}
		}

		// Only states with matchLen === 0 may participate in the hotAscii fast loop.
		let numHotStates = 1;
		while (numHotStates < depth1AsciiEnd && matchLen[numHotStates] === 0) {
			numHotStates += 1;
		}
		const hotAscii = new Int32Array(numHotStates * 128);
		for (let ch = 0; ch < 128; ch += 1) {
			hotAscii[ch] = rootAscii[ch]!;
		}
		for (let s = 1; s < numHotStates; s += 1) {
			const base = s << 7;
			// Every depth-1 state has fail[s] === 0, so any non-matching ASCII char
			// transitions directly to rootAscii[ch].
			hotAscii.set(rootAscii, base);
			const map = edges[s]!;
			if (map !== null) {
				for (const [ch, next] of map) {
					if (ch < 128) hotAscii[base | ch] = next;
				}
			} else if (singleChar[s] !== -1 && singleChar[s]! < 128) {
				hotAscii[base | singleChar[s]!] = singleNext[s]!;
			}
		}

		return new AhoCorasickAutomaton(
			Int32Array.from(depth),
			fail,
			Int32Array.from(matchLen),
			rootAscii,
			rootNonAscii,
			Int32Array.from(singleChar),
			Int32Array.from(singleNext),
			edges,
			hotAscii,
			numHotStates,
		);
	}

	private transition(state: number, ch: number): number {
		while (state !== 0) {
			if (this.singleChar[state] === ch) {
				return this.singleNext[state]!;
			}
			const map = this.edges[state]!;
			if (map !== null) {
				const next = map.get(ch);
				if (next !== undefined) return next;
			}
			state = this.fail[state]!;
		}
		return ch < 128 ? this.rootAscii[ch]! : (this.rootNonAscii?.get(ch) ?? 0);
	}

	/**
	 * Shared single-pass scanner for both `mask()` (`cursor === null`, flushing
	 * to the end of `text`) and `MaskedStream.write()` (mutating a reusable
	 * `ScanCursor` in place and holding back the active prefix tail).
	 */
	scan(text: string, startIndex: number, cursor: ScanCursor | null): string {
		const len = text.length;
		const hotAscii = this.hotAscii;
		const numHotStates = this.numHotStates;
		const rootAscii = this.rootAscii;
		const rootNonAscii = this.rootNonAscii;
		const singleChar = this.singleChar;
		const singleNext = this.singleNext;
		const edges = this.edges;
		const matchLen = this.matchLen;
		const depth = this.depth;

		let parts: string[] | null = null;
		let emitPos = 0;
		let state = cursor === null ? 0 : cursor.state;
		let bestStart = cursor === null ? -1 : cursor.bestStart;
		let bestEnd = cursor === null ? -1 : cursor.bestEnd;
		let i = startIndex;

		while (true) {
			while (i < len) {
				if (bestStart === -1 && state < numHotStates) {
					while (i < len) {
						const ch = text.charCodeAt(i);
						if (ch >= 128) break;
						const next = hotAscii[(state << 7) | ch]!;
						if (next >= numHotStates) {
							state = next;
							i += 1;
							break;
						}
						state = next;
						i += 1;
					}
					if (state >= numHotStates) {
						const mLen = matchLen[state]!;
						if (mLen > 0) {
							bestStart = i - mLen;
							bestEnd = i;
							if (singleChar[state] === -1 && edges[state] === null) {
								if (parts === null) parts = [];
								if (bestStart > emitPos) parts.push(text.slice(emitPos, bestStart));
								parts.push(SECRET_MASK);
								emitPos = bestEnd;
								state = 0;
								bestStart = -1;
								bestEnd = -1;
							}
						}
						continue;
					}
					if (i >= len) break;
				}

				const ch = text.charCodeAt(i);
				if (state < numHotStates && ch < 128) {
					state = hotAscii[(state << 7) | ch]!;
				} else if (state === 0) {
					state = ch < 128 ? rootAscii[ch]! : (rootNonAscii?.get(ch) ?? 0);
				} else if (singleChar[state] === ch) {
					state = singleNext[state]!;
				} else {
					state = this.transition(state, ch);
				}

				const pos = i + 1;
				const mLen = matchLen[state]!;
				if (mLen > 0) {
					const start = pos - mLen;
					if (bestStart === -1 || start <= bestStart) {
						bestStart = start;
						bestEnd = pos;
					}
				}

				if (
					bestStart !== -1 &&
					(pos - depth[state]! > bestStart ||
						(singleChar[state] === -1 && edges[state] === null))
				) {
					if (parts === null) parts = [];
					if (bestStart > emitPos) parts.push(text.slice(emitPos, bestStart));
					parts.push(SECRET_MASK);
					emitPos = bestEnd;
					i = bestEnd;
					state = 0;
					bestStart = -1;
					bestEnd = -1;
					continue;
				}

				i += 1;
			}

			if (cursor !== null) {
				cursor.state = state;
				cursor.bestStart = bestStart;
				cursor.bestEnd = bestEnd;

				const keep = depth[state]!;
				const safeEnd = len - keep;
				if (keep === 0) {
					cursor.held = "";
				} else {
					cursor.held = safeEnd === 0 ? text : text.slice(safeEnd);
					if (bestStart !== -1) {
						cursor.bestStart = bestStart - safeEnd;
						cursor.bestEnd = bestEnd - safeEnd;
					}
				}

				if (parts === null) {
					if (safeEnd === 0) return "";
					return safeEnd === len ? text : text.slice(0, safeEnd);
				}
				if (safeEnd > emitPos) parts.push(text.slice(emitPos, safeEnd));
				return parts.join("");
			}

			if (bestStart === -1) break;
			if (parts === null) parts = [];
			if (bestStart > emitPos) parts.push(text.slice(emitPos, bestStart));
			parts.push(SECRET_MASK);
			emitPos = bestEnd;
			i = bestEnd;
			state = 0;
			bestStart = -1;
			bestEnd = -1;
			if (i >= len) break;
		}

		if (parts === null) return text;
		if (emitPos < len) parts.push(text.slice(emitPos));
		return parts.join("");
	}

	mask(text: string): string {
		return this.scan(text, 0, null);
	}
}

/**
 * Collects likely secret values from an environment map (API keys, tokens,
 * webhook secrets, PEM private key lines, etc.), skipping naming/config keys.
 */
export function collectSecretsFromEnv(
	env: Readonly<Record<string, string | undefined>>,
): string[] {
	const values = new Set<string>();
	for (const [key, raw] of Object.entries(env)) {
		if (!raw || NAMING_KEY.test(key) || !SECRET_KEY.test(key)) continue;
		const trimmed = raw.trim();
		if (trimmed.includes("\n")) {
			// For multiline PEM keys or JSON blobs, also register individual long lines.
			for (const line of trimmed.split(/\r?\n/)) {
				const part = line.trim();
				if (part.startsWith("-----")) continue;
				if (isMaskableSecret(part)) values.add(part);
			}
		}
		if (isMaskableSecret(trimmed)) values.add(trimmed);
	}
	return [...values];
}

export interface MaskedStream {
	write(chunk: string): string;
	flush(): string;
}

interface MaskableToolResult {
	readonly output?: readonly ({ type: string; text?: string } | object)[];
	readonly structuredOutput?: unknown;
	readonly details?: unknown;
	readonly diagnostics?: readonly { message: string }[];
}

/**
 * Masks known secret values in strings, structured tool results, and streaming
 * output chunks before they reach durable logs or model contexts.
 */
export class SecretMasker {
	private readonly valuesSet = new Set<string>();
	private readonly permanentValues = new Set<string>();
	private readonly temporaryCounts = new Map<string, number>();
	private readonly dynamicSources: Array<() => readonly string[]> = [];
	private automaton: AhoCorasickAutomaton | null = null;
	private compileVersion = 0;
	private dirty = false;

	constructor(initial: readonly string[] = []) {
		this.addMany(initial);
	}

	add(value: string | null | undefined): void {
		if (!value) return;
		const trimmed = value.trim();
		if (!isMaskableSecret(trimmed)) return;
		this.permanentValues.add(trimmed);
		if (this.valuesSet.has(trimmed)) return;
		this.valuesSet.add(trimmed);
		this.dirty = true;
	}

	/**
	 * Registers a short-lived secret (such as a per-brief GitHub installation
	 * token) with reference counting so concurrent briefs sharing a token stay
	 * masked until the last one releases it, without growing the masker forever.
	 */
	addTemporary(value: string | null | undefined): () => void {
		if (!value) return () => {};
		const trimmed = value.trim();
		if (!isMaskableSecret(trimmed)) return () => {};
		const prev = this.temporaryCounts.get(trimmed) ?? 0;
		this.temporaryCounts.set(trimmed, prev + 1);
		if (!this.valuesSet.has(trimmed)) {
			this.valuesSet.add(trimmed);
			this.dirty = true;
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const current = this.temporaryCounts.get(trimmed) ?? 0;
			if (current <= 1) {
				this.temporaryCounts.delete(trimmed);
				if (!this.permanentValues.has(trimmed) && this.valuesSet.delete(trimmed)) {
					this.dirty = true;
				}
			} else {
				this.temporaryCounts.set(trimmed, current - 1);
			}
		};
	}

	addMany(values: readonly (string | null | undefined)[]): void {
		for (const value of values) this.add(value);
	}

	addSource(source: () => readonly string[]): void {
		this.dynamicSources.push(source);
		this.dirty = true;
	}

	private compile(): void {
		let changed = this.dirty;
		if (this.dynamicSources.length > 0) {
			for (const source of this.dynamicSources) {
				for (const candidate of source()) {
					const trimmed = candidate.trim();
					if (isMaskableSecret(trimmed) && !this.valuesSet.has(trimmed)) {
						this.valuesSet.add(trimmed);
						changed = true;
					}
				}
			}
		}
		if (!changed) return;
		this.dirty = false;
		this.automaton = AhoCorasickAutomaton.build(this.valuesSet);
		this.compileVersion += 1;
	}

	mask(text: string): string {
		this.compile();
		const automaton = this.automaton;
		if (!automaton || text.length < MIN_SECRET_LENGTH) return text;
		return automaton.mask(text);
	}

	maskValue<T>(value: T): T {
		if (typeof value === "string") return this.mask(value) as T;
		if (Array.isArray(value)) {
			let changed = false;
			const mapped = value.map((item: unknown) => {
				const masked = this.maskValue(item);
				if (masked !== item) changed = true;
				return masked;
			});
			return (changed ? mapped : value) as T;
		}
		if (value && typeof value === "object" && !ArrayBuffer.isView(value)) {
			let changed = false;
			const entries = Object.entries(value).map(([key, item]) => {
				const masked =
					key === "data" && (value as { type?: unknown }).type === "image"
						? item
						: this.maskValue(item);
				if (masked !== item) changed = true;
				return [key, masked] as const;
			});
			return (changed ? Object.fromEntries(entries) : value) as T;
		}
		return value;
	}

	maskToolResult<T extends MaskableToolResult>(result: T): T | undefined {
		this.compile();
		if (!this.automaton) return undefined;
		const output = this.maskValue(result.output);
		const structuredOutput = this.maskValue(result.structuredOutput);
		const details = this.maskValue(result.details);
		const diagnostics = this.maskValue(result.diagnostics);
		if (
			output === result.output &&
			structuredOutput === result.structuredOutput &&
			details === result.details &&
			diagnostics === result.diagnostics
		) {
			return undefined;
		}
		return {
			...result,
			...(output === undefined ? {} : { output }),
			...(structuredOutput === undefined ? {} : { structuredOutput }),
			...(details === undefined ? {} : { details }),
			...(diagnostics === undefined ? {} : { diagnostics }),
		};
	}

	/**
	 * Streaming masker: runs a single pass through the compiled Aho-Corasick
	 * automaton and holds back only the active prefix state depth so secrets
	 * split across chunks are masked without rescanning trailing tails.
	 */
	stream(): MaskedStream {
		const cursor: ScanCursor = {
			state: 0,
			bestStart: -1,
			bestEnd: -1,
			held: "",
		};
		let streamVersion = -1;

		return {
			write: (chunk) => {
				if (chunk.length === 0 && cursor.held.length === 0) return "";
				this.compile();
				const automaton = this.automaton;
				if (!automaton) {
					streamVersion = this.compileVersion;
					cursor.state = 0;
					cursor.bestStart = -1;
					cursor.bestEnd = -1;
					if (cursor.held.length === 0) return chunk;
					const out = cursor.held + chunk;
					cursor.held = "";
					return out;
				}

				let text: string;
				let startIndex: number;
				if (streamVersion !== this.compileVersion) {
					streamVersion = this.compileVersion;
					cursor.state = 0;
					cursor.bestStart = -1;
					cursor.bestEnd = -1;
					text = cursor.held.length === 0 ? chunk : cursor.held + chunk;
					startIndex = 0;
				} else if (cursor.held.length === 0) {
					text = chunk;
					startIndex = 0;
				} else {
					text = cursor.held + chunk;
					startIndex = cursor.held.length;
				}

				return automaton.scan(text, startIndex, cursor);
			},
			flush: () => {
				const rest = cursor.held;
				cursor.held = "";
				cursor.state = 0;
				cursor.bestStart = -1;
				cursor.bestEnd = -1;
				const masked = rest.length === 0 ? "" : this.mask(rest);
				streamVersion = this.compileVersion;
				return masked;
			},
		};
	}
}

export function createSecretMaskingHook(masker: SecretMasker) {
	return hook(ToolTask, {
		afterTool: (_call, result) => masker.maskToolResult(result),
	});
}
