/**
 * Vocabulary for the crawl service and its JSONL data asset.
 * @module @agent-crawler/crawl/types
 */

/** One crawl request. The topic is the only required input. */
export interface CrawlRequest {
  /** Human-readable subject; also used for the dataset filename. */
  readonly topic: string
  /**
   * Restrict fetch seeds and followed links to this host and its subdomains.
   * Accepts a bare host, `www.` prefix, or an HTTP(S) URL.
   */
  readonly site?: string
  /** Per-run document cap; overrides the plugin's `maxPages`. */
  readonly maxPages?: number
  /**
   * Final search queries supplied by the caller. When present they replace the
   * rule-generated templates, letting a model expand slang, nicknames, or memes
   * before the crawl starts. Each entry is a complete query; `{topic}` is not
   * interpolated. The `site` qualifier is still applied when absent.
   */
  readonly queries?: readonly string[]
}

/** A source page successfully fetched and extracted. */
export interface CrawlDocumentRecord {
  readonly type: 'document'
  readonly taskId: string
  readonly topic: string
  readonly query: string
  readonly url: string
  readonly finalUrl: string
  readonly depth: number
  readonly fetchedAt: string
  readonly statusCode: number
  readonly contentType: 'html' | 'text'
  readonly truncated: boolean
  readonly textTruncated: boolean
  readonly contentHash: string
  readonly title: string
  readonly text: string
  readonly links: readonly string[]
  /**
   * Fetch provider that served this page. Present when an ordered fallback
   * chain (for example `[firecrawl, http]`) served the request.
   */
  readonly fetchedBy?: string
  /** Search backends that surfaced this URL as a seed, in configured order. */
  readonly discoveredBy?: readonly string[]
  readonly canonicalUrl?: string
  readonly siteName?: string
  readonly author?: string
  readonly publishedAt?: string
  readonly description?: string
}

/** A URL that could not be fetched or extracted. */
export interface CrawlFailureRecord {
  readonly type: 'failure'
  readonly taskId: string
  readonly topic: string
  readonly query: string
  readonly url: string
  readonly depth: number
  readonly failedAt: string
  readonly error: string
  /** Search backends that surfaced this URL as a seed, in configured order. */
  readonly discoveredBy?: readonly string[]
}

/** A search query, or one backend participating in it, that failed. */
export interface CrawlSearchFailureRecord {
  readonly type: 'search-failure'
  readonly taskId: string
  readonly topic: string
  readonly query: string
  /** Backend id for a partial fused-search failure; omitted for a total failure. */
  readonly provider?: string
  readonly failedAt: string
  readonly error: string
}

/** One line in the JSONL dataset. */
export type CrawlRecord = CrawlDocumentRecord | CrawlFailureRecord | CrawlSearchFailureRecord

/** Compact failure summary returned to the caller. */
export interface CrawlFailureSummary {
  readonly url: string
  readonly depth: number
  readonly error: string
}

/** Compact search-failure summary returned to the caller. */
export interface CrawlSearchFailureSummary {
  readonly query: string
  /** Backend id for a partial fused-search failure; omitted for a total failure. */
  readonly provider?: string
  readonly error: string
}

/** One source reference in the crawl result. */
export interface CrawlSourceRef {
  readonly url: string
  readonly title?: string
}

/** Outcome of one crawl task. */
export interface CrawlResult {
  readonly taskId: string
  readonly topic: string
  /** Absolute path of the JSONL data asset. */
  readonly datasetPath: string
  readonly startedAt: string
  readonly finishedAt: string
  readonly queries: readonly string[]
  /** Normalized site restriction, when one was requested. */
  readonly site?: string
  /** Search sources excluded because they were outside `site`. */
  readonly filteredSources: number
  readonly documents: number
  readonly failures: readonly CrawlFailureSummary[]
  readonly searchFailures: readonly CrawlSearchFailureSummary[]
  readonly sources: readonly CrawlSourceRef[]
}
