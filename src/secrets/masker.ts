import { hook, ToolTask } from "@earendil-works/pi-durable";
import { AhoCorasickAutomaton, type ScanCursor } from "./automaton.ts";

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

	private compile(): void {
		if (!this.dirty) return;
		this.dirty = false;
		this.automaton = AhoCorasickAutomaton.build(this.valuesSet, SECRET_MASK);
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

				return automaton.scanChunk(text, startIndex, cursor);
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
