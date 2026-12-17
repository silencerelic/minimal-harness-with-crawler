/**
 * Vocabulary for the web capability seam. Search and fetch deliberately share
 * one seam but keep separate request and result types.
 * @module @agent-crawler/web/types
 */

/**
 * Strategy used when several search backends answer one query.
 * `merge` interleaves results by rank; `rrf` uses Reciprocal Rank Fusion.
 */
export type WebSearchStrategy = 'merge' | 'rrf'

/** One search request. A consumer may issue several for one answer. */
export interface WebSearchRequest {
  /** Query text. */
  readonly query: string
  /** Upper bound on returned sources; the seam enforces it. */
  readonly maxResults?: number
}

/** A provider's excerpt and its own date label, which can be relative. */
export interface SearchExcerpt {
  readonly snippet?: string
  readonly dateLabel?: string
  /** Publication date explicitly provided by the search backend. */
  readonly publishedAt?: string
}

/** One citeable search source. */
export interface WebSearchSource extends SearchExcerpt {
  /** Canonical URL. */
  readonly url: string
  /** Page title, when the provider returns one. */
  readonly title?: string
  /** Per-backend evidence for this URL before rank-based metadata selection. */
  readonly observations?: readonly (SearchExcerpt & { readonly provider: string })[]
  /** Longer excerpt intended for model reading. */
  readonly summary?: string
  /**
   * Provider ids that returned this URL, in configured order. Present on
   * fused results; the array has more than one entry when backends agree.
   */
  readonly foundBy?: readonly string[]
}

/** Outcome of one backend participating in a fused search. */
export interface WebSearchBackendOutcome {
  /** UTC receipt time of a successful provider response. */
  readonly fetchedAt?: string
  /** Stable provider id. */
  readonly id: string
  /** True when this backend returned sources. */
  readonly ok: boolean
  /** Number of sources returned before fusion. */
  readonly sourceCount: number
  /** True when this backend capped its own result list. */
  readonly truncated: boolean
  /** Stable error code when `ok` is false. */
  readonly errorCode?: string
  /** Short failure detail when `ok` is false. */
  readonly error?: string
}

/** Normalized search outcome. */
export interface WebSearchResult {
  /** Optional provider-generated answer or summary text. */
  readonly content?: string
  /** Sources, already truncated to the request's `maxResults`. */
  readonly sources: readonly WebSearchSource[]
  /** True when the seam dropped sources to honor `maxResults`. */
  readonly truncated: boolean
  /**
   * Per-backend outcomes for a fused search. Omitted for a single-provider
   * search, where a failure is thrown instead of reported here.
   */
  readonly backends?: readonly WebSearchBackendOutcome[]
}

/** One fetch request. */
export interface WebFetchRequest {
  /** Absolute URL to retrieve. */
  readonly url: string
  /** Read explicitly requested image bytes using a capable provider. */
  readonly image?: boolean
  /** Caller deadline used to decide whether a fallback can finish. */
  readonly researchDeadline?: number
}

/** Decoded fetch body, classified by content kind. */
export type WebFetchBody =
  | { readonly kind: 'html'; readonly content: string }
  | { readonly kind: 'text'; readonly content: string }

/** Outcome of one backend participating in a fetch fallback chain. */
export interface WebFetchBackendOutcome {
  /** Stable provider id. */
  readonly id: string
  /** True when this backend produced the returned resource. */
  readonly ok: boolean
  /** Stable error code when `ok` is false. */
  readonly errorCode?: string
  /** Short failure detail when `ok` is false. */
  readonly error?: string
}

/** Normalized fetch outcome. A non-2xx response is a result, not an error. */
export interface WebFetchResult {
  /** Modification and archive capture labels supplied by the provider. */
  readonly updatedAt?: string
  readonly archivedAt?: string
  /** Page publication metadata supplied independently of the body. */
  readonly publishedAt?: string
  /** Final URL after allowed redirects. */
  readonly url: string
  /** HTTP status code. */
  readonly statusCode: number
  /** Decoded body. */
  readonly body: WebFetchBody
  /** Bounded, validated image bytes returned for an explicit image request. */
  readonly image?: { readonly mediaType: string; readonly data: string }
  /** Delay advertised by a target server, if supplied. */
  readonly retryAfterMs?: number
  /** True when the provider capped the body. */
  readonly truncated: boolean
  /**
   * Provider id that served the result. Present only when a fetch fallback
   * chain is configured.
   */
  readonly fetchedBy?: string
  /**
   * Per-backend outcomes for a fetch fallback chain, in attempt order. Omitted
   * for a single-provider fetch, where a failure is thrown instead.
   */
  readonly backends?: readonly WebFetchBackendOutcome[]
}

/** A search-capable backend registered on `ctx.web`. */
export interface WebSearchProvider {
  /** Stable provider id, unique within the search registry. */
  readonly id: string
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /**
   * Run one search.
   * @param request - query and optional result bound.
   * @param signal - cancellation forwarded to the backend.
   * @returns normalized sources.
   */
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

/** One registered web provider, as reported by selection diagnostics. */
export interface WebProviderSelection {
  /** Stable provider id. */
  readonly id: string
  /** True when this provider is currently selected. */
  readonly selected: boolean
  /** Result of the provider's cheap availability check. */
  readonly available: boolean
}

/** A fetch-capable backend registered on `ctx.web`. */
export interface WebFetchProvider {
  /** Stable provider id, unique within the fetch registry. */
  readonly id: string
  /** Whether this provider can return validated image bytes. */
  readonly supportsImages?: boolean
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /**
   * Retrieve one resource.
   * @param request - the URL to fetch.
   * @param signal - cancellation forwarded to the backend.
   * @returns the normalized resource.
   */
  fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>
}
