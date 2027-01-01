import type { Logger } from "../logger.ts";
import {
	createConcurrencyLimiter,
	normalizeConcurrency,
	runWithConcurrency,
	type ConcurrencyLimiter,
} from "./concurrency.ts";
import type { GitHubRequestFn } from "./transport.ts";
import type { GitHubResponse, PaginatedItem } from "./types.ts";

export const MAX_PAGINATION_PAGES = 100;
export const DEFAULT_PAGINATION_CONCURRENCY = 5;

export interface PaginateOptions {
	concurrency?: number | undefined;
	limiter?: ConcurrencyLimiter | undefined;
}

export interface CreatePaginatorOptions {
	baseUrl: string;
	request: GitHubRequestFn;
	logger?: Logger | undefined;
}

const NEXT_LINK_RE = /<([^>]+)>\s*;\s*[^,]*\brel=(?:"next"|next(?=[;\s,]|$))/i;
const LAST_LINK_RE = /<([^>]+)>\s*;\s*[^,]*\brel=(?:"last"|last(?=[;\s,]|$))/i;

function extractLink(linkHeader: string | undefined, rel: "next" | "last"): string | null {
	if (!linkHeader) return null;
	const match = (rel === "next" ? NEXT_LINK_RE : LAST_LINK_RE).exec(linkHeader);
	return match?.[1] ?? null;
}

function resolvePaginationUrl(rawUrl: string, baseUrl: string, baseOrigin: string): URL {
	const parsed = new URL(rawUrl, `${baseUrl}/`);
	if (parsed.origin !== baseOrigin) {
		throw new Error(
			`Refusing to follow cross-origin GitHub pagination link: ${parsed.origin}`,
		);
	}
	return parsed;
}

function parsePositiveIntParam(url: URL, name: string): number | null {
	const raw = url.searchParams.get(name);
	if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
	const value = Number(raw);
	return Number.isSafeInteger(value) ? value : null;
}

function haveSamePaginationBase(nextUrl: URL, lastUrl: URL): boolean {
	if (nextUrl.pathname !== lastUrl.pathname) return false;
	const stripPage = (url: URL): string => {
		const params = new URLSearchParams(url.searchParams);
		params.delete("page");
		params.sort();
		return params.toString();
	};
	return stripPage(nextUrl) === stripPage(lastUrl);
}

function buildParallelPageUrls(
	parsedNext: URL,
	parsedLast: URL,
	initialUrl: string | undefined,
): string[] | null {
	const nextPage = parsePositiveIntParam(parsedNext, "page");
	const lastPage = parsePositiveIntParam(parsedLast, "page");
	if (nextPage !== 2 || lastPage === null || lastPage < 2) return null;
	if (!haveSamePaginationBase(parsedNext, parsedLast)) return null;
	if (initialUrl && parsedNext.toString() === initialUrl) return null;

	const cappedLastPage = Math.min(lastPage, MAX_PAGINATION_PAGES);
	const urls: string[] = [];
	for (let page = 2; page <= cappedLastPage; page += 1) {
		const pageUrl = new URL(parsedNext.toString());
		pageUrl.searchParams.set("page", String(page));
		urls.push(pageUrl.toString());
	}
	return urls;
}

function extractPageItems(data: unknown): unknown[] {
	if (Array.isArray(data)) return data;
	if (data && typeof data === "object" && "repositories" in data) {
		const repos = (data as { repositories?: unknown }).repositories;
		if (Array.isArray(repos)) return repos;
	}
	return [];
}

function resolvePaginationPool(paginateOptions?: PaginateOptions): {
	limiter: ConcurrencyLimiter;
	poolConcurrency: number;
} {
	const limiter =
		paginateOptions?.limiter ??
		createConcurrencyLimiter(
			normalizeConcurrency(paginateOptions?.concurrency, DEFAULT_PAGINATION_CONCURRENCY),
		);
	const limiterConcurrency = normalizeConcurrency(limiter.maxConcurrency, 1);
	const poolConcurrency =
		paginateOptions?.concurrency !== undefined
			? Math.min(
					normalizeConcurrency(paginateOptions.concurrency, DEFAULT_PAGINATION_CONCURRENCY),
					limiterConcurrency,
				)
			: limiterConcurrency;
	return { limiter, poolConcurrency };
}

async function fetchPagesInParallel(
	urls: readonly string[],
	limiter: ConcurrencyLimiter,
	poolConcurrency: number,
	request: GitHubRequestFn,
): Promise<unknown[]> {
	const pageResults = await runWithConcurrency(
		urls,
		async (url) => {
			const pageResponse = await limiter.run(() => request(url));
			return extractPageItems(pageResponse.data);
		},
		{ concurrency: poolConcurrency },
	);
	const items: unknown[] = [];
	for (const page of pageResults) {
		if (page) {
			items.push(...page);
		}
	}
	return items;
}

async function fetchPagesSequentially(
	firstNext: URL,
	visited: Set<string>,
	limiter: ConcurrencyLimiter,
	options: { baseUrl: string; baseOrigin: string; request: GitHubRequestFn; logger?: Logger | undefined },
): Promise<unknown[]> {
	const items: unknown[] = [];
	let pages = 1;
	let parsedNext: URL | null = firstNext;
	while (parsedNext && pages < MAX_PAGINATION_PAGES) {
		const resolvedNext = parsedNext.toString();
		if (visited.has(resolvedNext)) {
			options.logger?.debug(`Stopping GitHub pagination on repeated link: ${parsedNext.pathname}`);
			break;
		}
		visited.add(resolvedNext);
		const response = await limiter.run(() => options.request(resolvedNext));
		pages += 1;
		items.push(...extractPageItems(response.data));
		const nextUrl = extractLink(response.headers["link"], "next");
		parsedNext = nextUrl ? resolvePaginationUrl(nextUrl, options.baseUrl, options.baseOrigin) : null;
	}
	return items;
}

export function createPaginator(options: CreatePaginatorOptions) {
	const baseUrl = options.baseUrl.replace(/\/+$/, "");
	const baseOrigin = new URL(baseUrl).origin;
	const { request, logger } = options;

	return async function paginate<P, D>(
		endpoint: (params?: P) => Promise<GitHubResponse<D>>,
		params?: P,
		paginateOptions?: PaginateOptions,
	): Promise<PaginatedItem<D>[]> {
		const { limiter, poolConcurrency } = resolvePaginationPool(paginateOptions);
		const visited = new Set<string>();
		const firstResponse: GitHubResponse<unknown> = await limiter.run(() => endpoint(params));
		const initialUrl = firstResponse.url;
		if (initialUrl) {
			visited.add(initialUrl);
		}

		const results = [...extractPageItems(firstResponse.data)];
		const linkHeader = firstResponse.headers["link"];
		const nextUrl = extractLink(linkHeader, "next");
		if (!nextUrl) {
			return results as PaginatedItem<D>[];
		}

		const parsedFirstNext = resolvePaginationUrl(nextUrl, baseUrl, baseOrigin);
		const lastUrl = extractLink(linkHeader, "last");
		const parsedLast = lastUrl ? resolvePaginationUrl(lastUrl, baseUrl, baseOrigin) : null;
		const parallelUrls = parsedLast
			? buildParallelPageUrls(parsedFirstNext, parsedLast, initialUrl)
			: null;

		const remaining =
			parallelUrls && parallelUrls.length > 0
				? await fetchPagesInParallel(parallelUrls, limiter, poolConcurrency, request)
				: await fetchPagesSequentially(parsedFirstNext, visited, limiter, {
						baseUrl,
						baseOrigin,
						request,
						logger,
					});

		results.push(...remaining);
		return results as PaginatedItem<D>[];
	};
}
