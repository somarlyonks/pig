export interface ConcurrencyLimiter {
	readonly maxConcurrency: number;
	run<T>(fn: () => Promise<T>): Promise<T>;
}

export interface RunWithConcurrencyOptions<T> {
	concurrency: number;
	onError?: ((error: unknown, item: T, index: number) => void) | undefined;
}

export function normalizeConcurrency(value: number | undefined, fallback: number): number {
	const raw = value ?? fallback;
	return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

export function createConcurrencyLimiter(maxConcurrency: number): ConcurrencyLimiter {
	const limit = normalizeConcurrency(maxConcurrency, 1);
	let active = 0;
	const queue: (() => void)[] = [];

	const acquire = async (): Promise<void> => {
		if (active < limit) {
			active += 1;
			return;
		}
		await new Promise<void>((resolve) => {
			queue.push(resolve);
		});
	};

	const release = (): void => {
		const next = queue.shift();
		if (next) {
			next();
		} else {
			active -= 1;
		}
	};

	return {
		maxConcurrency: limit,
		async run<T>(fn: () => Promise<T>): Promise<T> {
			await acquire();
			try {
				return await fn();
			} finally {
				release();
			}
		},
	};
}

export async function runWithConcurrency<T, R>(
	items: readonly T[],
	worker: (item: T, index: number) => Promise<R>,
	options: RunWithConcurrencyOptions<T>,
): Promise<(R | undefined)[]> {
	const results: (R | undefined)[] = new Array<R | undefined>(items.length).fill(undefined);
	const workerCount = Math.min(items.length, normalizeConcurrency(options.concurrency, 1));
	if (workerCount === 0) return results;

	let nextIndex = 0;
	let failed = false;
	let firstError: unknown;

	const runWorker = async (): Promise<void> => {
		while (!failed && nextIndex < items.length) {
			const index = nextIndex;
			nextIndex += 1;
			const item = items[index] as T;
			try {
				results[index] = await worker(item, index);
			} catch (error) {
				if (options.onError) {
					options.onError(error, item, index);
				} else if (!failed) {
					failed = true;
					firstError = error;
				}
			}
		}
	};

	await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
	if (failed) {
		throw firstError;
	}
	return results;
}
