/**
 * Firecrawl implementation of the `WebFetchProvider` interface. It calls
 * `/v2/scrape` and returns the page HTML so the crawl pipeline keeps its own
 * content selection, link following, and provenance.
 * @module @agent-crawler/plugins/providers/web-fetch-firecrawl/provider
 */

import { dateLabel } from '../../../core/util/guards.ts'
import { unwrapPreformattedJson } from '../../../core/extract/index.ts'
import { HarnessError } from '../../../core/error/index.ts'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '../../../core/web/index.ts'

/** Provider id used in `ctx.web` configuration. */
export const FETCH_PROVIDER_ID = 'firecrawl'

/** Transport and extraction limits for the Firecrawl fetch provider. */
export interface FirecrawlFetchOptions {
  /** API key; omitted requests use Firecrawl's anonymous rate limit. */
  readonly apiKey?: string
  /** API base URL, including the version prefix. */
  readonly baseURL: string
  /** Firecrawl scrape timeout in milliseconds. */
  readonly timeoutMs: number
  /** Local deadline for receiving the complete response, in milliseconds. */
  readonly requestTimeoutMs?: number
  /** Maximum decoded HTML or markdown characters kept in the body. */
  readonly maxBodyChars: number
  /** Ask Firecrawl to strip chrome before returning HTML. */
  readonly onlyMainContent: boolean
  /** Extra delay before Firecrawl reads the page, in milliseconds. */
  readonly waitForMs: number
  /** Reuse a cached scrape younger than this age; 0 always scrapes fresh. */
  readonly maxAgeMs: number
}

/** Firecrawl-backed fetch provider. */
export class FirecrawlFetchProvider implements WebFetchProvider {
  readonly id = FETCH_PROVIDER_ID
  private readonly requestTimeoutMs: number

  /**
   * @param options - resolved credential, endpoint, and limits.
   */
  constructor(readonly options: FirecrawlFetchOptions) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? options.timeoutMs + 5_000
  }

  /** @returns true; Firecrawl accepts anonymous scraping with lower limits. */
  available(): boolean {
    return true
  }

  /**
   * Scrape one URL through Firecrawl.
   * @param request - the URL to fetch.
   * @param signal - cancellation forwarded to the Firecrawl request.
   * @returns the normalized resource.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const url = parseUrl(request.url)
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
    }
    if (this.options.apiKey !== undefined) {
      headers.authorization = `Bearer ${this.options.apiKey}`
    }

    const timeout = AbortSignal.timeout(this.requestTimeoutMs)
    const composed = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    let response: Response
    try {
      response = await globalThis.fetch(`${this.options.baseURL}/scrape`, {
        method: 'POST',
        headers,
        signal: composed,
        body: JSON.stringify({
          url: url.href,
          formats: ['html'],
          onlyMainContent: this.options.onlyMainContent,
          waitFor: this.options.waitForMs,
          maxAge: this.options.maxAgeMs,
          timeout: this.options.timeoutMs,
        }),
      })
    } catch (error) {
      throw new HarnessError(
        `Firecrawl scrape failed for ${url.href}: ${errorMessage(error)}`,
        'WEB_FETCH_FAILED',
        { cause: error },
      )
    }

    let text: string
    try {
      text = await response.text()
    } catch (error) {
      throw new HarnessError(
        `Failed to read Firecrawl response for ${url.href}: ${errorMessage(error)}`,
        'WEB_FETCH_FAILED',
        { cause: error },
      )
    }
    if (!response.ok) {
      throw new HarnessError(
        `Firecrawl scrape returned HTTP ${response.status}: ${errorDetail(text)}`,
        'WEB_FETCH_HTTP_ERROR',
      )
    }

    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      throw new HarnessError(
        `Firecrawl scrape returned invalid JSON for ${url.href}`,
        'WEB_FETCH_BAD_RESPONSE',
      )
    }
    return mapScrapeResponse(payload, url.href, this.options.maxBodyChars)
  }
}

/**
 * Map one Firecrawl scrape payload to the fetch contract. A target page that
 * returned 4xx/5xx stays a result so the crawl layer records it as a failure;
 * only a malformed provider response becomes an error.
 * @param payload - parsed JSON from `/v2/scrape`.
 * @param requestedUrl - URL sent to Firecrawl, used when metadata omits the final URL.
 * @param maxBodyChars - character cap applied to the returned body.
 * @returns the normalized resource.
 */
export function mapScrapeResponse(
  payload: unknown,
  requestedUrl: string,
  maxBodyChars: number,
): WebFetchResult {
  if (!isRecord(payload)) {
    throw badResponse('Firecrawl response must be a JSON object')
  }
  if (payload.success !== true) {
    throw badResponse(`Firecrawl scrape failed: ${errorDetail(payload.error)}`)
  }
  if (!isRecord(payload.data)) {
    throw badResponse('Firecrawl response is missing the data object')
  }

  const data = payload.data
  const metadata = isRecord(data.metadata) ? data.metadata : {}
  const html = nonEmptyString(data.html) ?? nonEmptyString(data.rawHtml)
  const markdown = nonEmptyString(data.markdown)
  let content: string
  let kind: 'html' | 'text'
  if (html !== undefined) {
    const json = unwrapPreformattedJson(html)
    content = json ?? html
    kind = json === undefined ? 'html' : 'text'
  } else if (markdown !== undefined) {
    content = markdown
    kind = 'text'
  } else {
    throw badResponse('Firecrawl response contains neither HTML nor markdown')
  }

  const truncated = content.length > maxBodyChars
  const pageStatus = readStatusCode(metadata.statusCode)
  const updatedAt = dateLabel(metadata['article:modified_time']) ?? dateLabel(metadata.dateModified)
  const archivedAt = dateLabel(metadata['memento-datetime'])
  const publishedAt = dateLabel(metadata['article:published_time']) ?? dateLabel(metadata.publishedTime)
    ?? dateLabel(metadata.publishedDate) ?? dateLabel(metadata.datePublished)
  return {
    url: readFinalUrl(metadata.url) ?? requestedUrl,
    ...(updatedAt ? { updatedAt } : {}),
    ...(archivedAt ? { archivedAt } : {}),
    ...(publishedAt === undefined ? {} : { publishedAt }),
    statusCode: pageStatus === 304 ? 200 : pageStatus,
    body: {
      kind,
      content: truncated ? content.slice(0, maxBodyChars) : content,
    },
    truncated,
  }
}

/** Parse and validate an absolute HTTP(S) URL. */
function parseUrl(input: string): URL {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new HarnessError(`Invalid URL: ${input}`, 'WEB_INVALID_URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HarnessError(`Unsupported URL scheme: ${url.protocol}`, 'WEB_INVALID_URL')
  }
  return url
}

function readStatusCode(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : 200
}

function readFinalUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function badResponse(message: string): HarnessError {
  return new HarnessError(message, 'WEB_FETCH_BAD_RESPONSE')
}

function errorDetail(value: unknown): string {
  if (typeof value === 'string' && value.trim().length > 0) return value
  if (isRecord(value)) {
    const error = value.error
    if (typeof error === 'string' && error.trim().length > 0) return error
  }
  return 'no error detail'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
