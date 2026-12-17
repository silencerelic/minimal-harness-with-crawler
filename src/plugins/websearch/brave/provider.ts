/**
 * Brave Search implementation of the `WebSearchProvider` interface. It calls
 * the Brave Web Search API and maps `web.results` to normalized sources, so
 * crawl seeds do not depend on a model call.
 * @module @agent-crawler/plugins/websearch/brave/provider
 */

import { HarnessError } from '../../../core/error/index.ts'
import { dateLabel, isRecord } from '../../../core/util/guards.ts'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult, WebSearchSource } from '../../../core/web/index.ts'

/** Provider id used in `ctx.web` configuration. */
export const SEARCH_PROVIDER_ID = 'brave'

/** Brave API version prefix; `/web/search` is appended. */
export const DEFAULT_BASE_URL = 'https://api.search.brave.com/res/v1'

/** Default number of results requested from Brave. */
export const DEFAULT_COUNT = 10

/** Brave's documented upper bound for the `count` parameter. */
export const MAX_COUNT = 20

/** Default adult-content filter. */
export const DEFAULT_SAFESEARCH = 'moderate'

/** Accepted Brave `safesearch` values. */
export const SAFESEARCH_VALUES = ['off', 'moderate', 'strict'] as const

/** Brave safe-search setting. */
export type Safesearch = (typeof SAFESEARCH_VALUES)[number]

/** Resolved provider settings after config defaulting. */
export interface BraveSearchProviderOptions {
  /** Brave subscription token. */
  readonly apiKey: string
  /** API base URL; `/web/search` is appended. */
  readonly baseURL: string
  /** Default result count when the request does not set `maxResults`. */
  readonly count: number
  /** Adult-content filter sent with every query. */
  readonly safesearch: Safesearch
}

/** Brave-backed search provider. */
export class BraveSearchProvider implements WebSearchProvider {
  readonly id = SEARCH_PROVIDER_ID

  /**
   * @param options - resolved provider settings.
   */
  constructor(readonly options: BraveSearchProviderOptions) {}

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
      throw new HarnessError('Brave search requires an API key', 'WEB_CREDENTIAL_MISSING')
    }
    if (request.query.trim().length === 0) {
      throw new HarnessError('Search query must be non-empty', 'WEB_INVALID_REQUEST')
    }

    const count = Math.min(request.maxResults ?? this.options.count, MAX_COUNT)
    const endpoint = new URL(`${this.options.baseURL.replace(/\/+$/, '')}/web/search`)
    endpoint.searchParams.set('q', request.query)
    endpoint.searchParams.set('count', String(count))
    endpoint.searchParams.set('safesearch', this.options.safesearch)

    const init: RequestInit = {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'x-subscription-token': this.options.apiKey,
      },
    }
    if (signal !== undefined) init.signal = signal

    let response: Response
    try {
      response = await globalThis.fetch(endpoint, init)
    } catch (error) {
      throw new HarnessError(
        `Brave search request failed: ${error instanceof Error ? error.message : String(error)}`,
        'WEB_SEARCH_FAILED',
        { cause: error },
      )
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new HarnessError(
        `Brave search returned HTTP ${response.status}: ${detail.slice(0, 500)}`,
        'WEB_SEARCH_HTTP_ERROR',
      )
    }

    let data: unknown
    try {
      data = await response.json()
    } catch (error) {
      throw new HarnessError('Brave search returned malformed JSON', 'WEB_SEARCH_BAD_RESPONSE', { cause: error })
    }
    return mapSearchResponse(data)
  }
}

/**
 * Map a Brave Web Search response to normalized sources.
 * @param data - parsed response body.
 * @returns normalized sources, deduped by URL.
 * @throws {@link HarnessError} when the response contains no results.
 */
export function mapSearchResponse(data: unknown): WebSearchResult {
  const results = isRecord(data) && isRecord(data.web) && Array.isArray(data.web.results)
    ? data.web.results
    : []

  const sources: WebSearchSource[] = []
  const seen = new Set<string>()
  for (const result of results) {
    if (!isRecord(result) || typeof result.url !== 'string' || result.url.length === 0) continue
    if (seen.has(result.url)) continue
    seen.add(result.url)
    const date = dateLabel(result.page_age) ?? dateLabel(result.age)
    sources.push({
      ...(date === undefined ? {} : { dateLabel: date }),
      url: result.url,
      ...(typeof result.title === 'string' && result.title.length > 0 ? { title: result.title } : {}),
      ...(typeof result.description === 'string' && result.description.length > 0
        ? { snippet: result.description }
        : {}),
    })
  }

  if (sources.length === 0) {
    throw new HarnessError('Brave search returned no results', 'WEB_SEARCH_NO_RESULTS')
  }
  return { sources, truncated: false }
}
