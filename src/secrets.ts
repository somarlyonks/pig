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

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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
	private readonly dynamicSources: Array<() => readonly string[]> = [];
	private values: string[] = [];
	private pattern: RegExp | null = null;
	private longest = 0;
	private firstChars = new Set<string>();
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
		const sorted = [...this.valuesSet].sort((left, right) => right.length - left.length);
		this.values = sorted;
		this.longest = sorted[0]?.length ?? 0;
		this.firstChars = new Set(sorted.map((item) => item[0]!));
		this.pattern =
			sorted.length > 0 ? new RegExp(sorted.map(escapeRegex).join("|"), "g") : null;
	}

	mask(text: string): string {
		this.compile();
		const pattern = this.pattern;
		if (!pattern || text.length < MIN_SECRET_LENGTH) return text;
		pattern.lastIndex = 0;
		if (!pattern.test(text)) return text;
		pattern.lastIndex = 0;
		return text.replace(pattern, SECRET_MASK);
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
		if (!this.pattern) return undefined;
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
	 * Streaming masker: holds back any trailing substring that could be the
	 * prefix of a known secret so a secret split across chunks is still masked.
	 */
	stream(): MaskedStream {
		let held = "";
		return {
			write: (chunk) => {
				const text = this.mask(held + chunk);
				const keep = this.trailingPrefixLength(text);
				held = keep === 0 ? "" : text.slice(text.length - keep);
				return keep === 0 ? text : text.slice(0, text.length - keep);
			},
			flush: () => {
				const rest = this.mask(held);
				held = "";
				return rest;
			},
		};
	}

	private trailingPrefixLength(text: string): number {
		if (this.longest === 0) return 0;
		for (let at = Math.max(0, text.length - this.longest + 1); at < text.length; at += 1) {
			if (!this.firstChars.has(text[at]!)) continue;
			const tailLen = text.length - at;
			const tail = text.slice(at);
			for (const secret of this.values) {
				if (secret.length > tailLen && secret.startsWith(tail)) return tailLen;
			}
		}
		return 0;
	}
}

export function createSecretMaskingHook(masker: SecretMasker) {
	return hook(ToolTask, {
		afterTool: (_call, result) => masker.maskToolResult(result),
	});
}
