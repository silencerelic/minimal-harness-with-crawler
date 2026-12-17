/**
 * Tavily implementation of the `WebSearchProvider` interface. It calls the
 * Tavily Search API and maps ranked `results` to normalized sources, so crawl
 * seeds do not depend on a model-initiated tool call.
 * @module @agent-crawler/plugins/websearch/tavily/provider
 */

import { HarnessError } from '../../../core/error/index.ts'
import { dateLabel, isRecord } from '../../../core/util/guards.ts'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult, WebSearchSource } from '../../../core/web/index.ts'

/** Provider id used in `ctx.web` configuration. */
export const SEARCH_PROVIDER_ID = 'tavily'

/** Default Tavily API base URL; `/search` is appended. */
export const DEFAULT_BASE_URL = 'https://api.tavily.com'

/** Default search depth. `advanced` costs two credits instead of one. */
export const DEFAULT_SEARCH_DEPTH = 'advanced'

/** Accepted Tavily `search_depth` values. */
export const SEARCH_DEPTH_VALUES = ['advanced', 'basic', 'fast', 'ultra-fast'] as const

/** Tavily search-depth setting. */
export type SearchDepth = (typeof SEARCH_DEPTH_VALUES)[number]

/** Default result count when a request does not bound it. */
export const DEFAULT_MAX_RESULTS = 10

/** Tavily's documented upper bound for `max_results`. */
export const MAX_RESULTS = 20

/** Resolved provider settings after config defaulting. */
export interface TavilySearchProviderOptions {
  /** Tavily API key. */
  readonly apiKey: string
  /** API base URL; `/search` is appended. */
  readonly baseURL: string
  /** Latency/relevance tradeoff sent with every query. */
  readonly searchDepth: SearchDepth
  /** Default result count when the request does not set `maxResults`. */
  readonly maxResults: number
}

/** Tavily-backed search provider. */
export class TavilySearchProvider implements WebSearchProvider {
  readonly id = SEARCH_PROVIDER_ID

  /**
   * @param options - resolved provider settings.
   */
  constructor(readonly options: TavilySearchProviderOptions) {}

  /** @returns whether the provider has a credential configured. */
  available(): boolean {
    return this.options.apiKey.trim().length > 0
  }

  /**
   * Run one search.
   * @param request - query and optional result bound.
   * @param signal - cancellation forwarded to the HTTP request.
   * @returns normalized sources.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    if (!this.available()) {
      throw new HarnessError('Tavily search requires an API key', 'WEB_CREDENTIAL_MISSING')
    }
    if (request.query.trim().length === 0) {
      throw new HarnessError('Search query must be non-empty', 'WEB_INVALID_REQUEST')
    }

    const maxResults = Math.min(request.maxResults ?? this.options.maxResults, MAX_RESULTS)
    const endpoint = `${this.options.baseURL.replace(/\/+$/, '')}/search`
    const init: RequestInit = {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${this.options.apiKey}`,
      },
      body: JSON.stringify({
        query: request.query,
        search_depth: this.options.searchDepth,
        max_results: maxResults,
      }),
    }
    if (signal !== undefined) init.signal = signal

    let response: Response
    try {
      response = await globalThis.fetch(endpoint, init)
    } catch (error) {
      throw new HarnessError(
        `Tavily search request failed: ${error instanceof Error ? error.message : String(error)}`,
        'WEB_SEARCH_FAILED',
        { cause: error },
      )
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new HarnessError(
        `Tavily search returned HTTP ${response.status}: ${detail.slice(0, 500)}`,
        'WEB_SEARCH_HTTP_ERROR',
      )
    }

    let data: unknown
    try {
      data = await response.json()
    } catch (error) {
      throw new HarnessError('Tavily search returned malformed JSON', 'WEB_SEARCH_BAD_RESPONSE', { cause: error })
    }
    return mapSearchResponse(data)
  }
}

/**
 * Map a Tavily Search response to normalized sources.
 * @param data - parsed response body.
 * @returns normalized sources, deduped by URL.
 * @throws {@link HarnessError} when the response contains no results.
 */
export function mapSearchResponse(data: unknown): WebSearchResult {
  const results = isRecord(data) && Array.isArray(data.results) ? data.results : []

  const sources: WebSearchSource[] = []
  const seen = new Set<string>()
  for (const result of results) {
    if (!isRecord(result) || typeof result.url !== 'string' || result.url.length === 0) continue
    if (seen.has(result.url)) continue
    seen.add(result.url)
    const date = dateLabel(result.published_date)
    sources.push({
      ...(date === undefined ? {} : { dateLabel: date, publishedAt: date }),
      url: result.url,
      ...(typeof result.title === 'string' && result.title.length > 0 ? { title: result.title } : {}),
      ...(typeof result.content === 'string' && result.content.length > 0
        ? { snippet: result.content }
        : {}),
    })
  }

  if (sources.length === 0) {
    throw new HarnessError('Tavily search returned no results', 'WEB_SEARCH_NO_RESULTS')
  }
  return { sources, truncated: false }
}
