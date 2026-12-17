import { HarnessError } from '../../../core/error/index.ts'
import { dateLabel, isRecord } from '../../../core/util/guards.ts'
import { canonicalizeUrl } from '../../../core/util/url.ts'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult, WebSearchSource } from '../../../core/web/index.ts'

export interface SerperSearchOptions {
  readonly id: string
  readonly apiKey: string
  readonly endpoint: string
  readonly maxResults: number
  readonly resultLimit: number
}

export class SerperSearchProvider implements WebSearchProvider {
  readonly id: string

  constructor(private readonly options: SerperSearchOptions) {
    this.id = options.id
  }

  available(): boolean {
    return this.options.apiKey.length > 0
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const maxResults = Math.min(request.maxResults ?? this.options.maxResults, this.options.resultLimit)
    const init: RequestInit = {
      method: 'POST',
      redirect: 'error',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-api-key': this.options.apiKey,
      },
      body: JSON.stringify({ q: request.query, num: maxResults }),
    }
    if (signal !== undefined) init.signal = signal

    let response: Response
    try {
      response = await globalThis.fetch(this.options.endpoint, init)
    } catch (error) {
      signal?.throwIfAborted()
      throw new HarnessError('Serper search request failed', 'WEB_SEARCH_FAILED', { cause: error })
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new HarnessError(`Serper search returned HTTP ${response.status}`, 'WEB_SEARCH_HTTP_ERROR')
    }

    let data: unknown
    try {
      data = await response.json()
    } catch (error) {
      signal?.throwIfAborted()
      throw new HarnessError('Serper search returned malformed JSON', 'WEB_SEARCH_BAD_RESPONSE', { cause: error })
    }
    return mapSearchResponse(data, maxResults)
  }
}

function mapSearchResponse(data: unknown, maxResults: number): WebSearchResult {
  if (!isRecord(data) || (data.organic !== undefined && !Array.isArray(data.organic))) {
    throw new HarnessError('Serper search returned an invalid organic result list', 'WEB_SEARCH_BAD_RESPONSE')
  }

  const sources: WebSearchSource[] = []
  const seen = new Set<string>()
  for (const result of data.organic ?? []) {
    if (!isRecord(result) || typeof result.link !== 'string') continue
    const url = canonicalizeUrl(result.link)
    if (url === undefined || seen.has(url)) continue
    if (sources.length === maxResults) return { sources, truncated: true }
    seen.add(url)
    const date = dateLabel(result.date)
    sources.push({
      ...(date === undefined ? {} : { dateLabel: date }),
      url,
      ...(typeof result.title === 'string' && result.title ? { title: result.title } : {}),
      ...(typeof result.snippet === 'string' && result.snippet ? { snippet: result.snippet } : {}),
    })
  }

  if (sources.length === 0) {
    throw new HarnessError('Serper search returned no organic results', 'WEB_SEARCH_NO_RESULTS')
  }
  return { sources, truncated: false }
}
