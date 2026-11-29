/**
 * DeepSeek implementation of the `WebSearchProvider` interface. It uses
 * DeepSeek's Anthropic-compatible Messages endpoint with the native
 * `web_search_20250305` server tool, so results are structured rather than
 * scraped from prose.
 * @module @agent-crawler/plugins/websearch/deepseek/provider
 */

import { HarnessError } from '../../../core/error/index.ts'
import { isRecord } from '../../../core/util/guards.ts'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult, WebSearchSource } from '../../../core/web/index.ts'

/** Provider id used in `ctx.web` configuration. */
export const SEARCH_PROVIDER_ID = 'deepseek'

/** Anthropic API version sent with every search request. */
export const ANTHROPIC_API_VERSION = '2023-06-01'

/** Upper bound on generated tokens for one auxiliary search turn. */
export const SEARCH_MAX_TOKENS = 2048

/**
 * System directive that requires the model to invoke the native search tool.
 * Without it the model may answer from memory and return no result blocks,
 * which would be misreported as `WEB_SEARCH_NO_RESULTS`.
 */
export const SEARCH_DIRECTIVE =
  'You are a web search backend. Always call the web_search tool with the user query. '
  + 'Do not answer from prior knowledge. Return the search results.'

/** Resolved provider settings after config defaulting. */
export interface DeepseekSearchProviderOptions {
  /** Provider API key. */
  readonly apiKey: string
  /** Anthropic-compatible base URL; `/messages` is appended. */
  readonly baseURL: string
  /** Anthropic-format model id. */
  readonly model: string
  /** Maximum native `web_search` uses in one request. */
  readonly maxUses: number
}

/** DeepSeek-backed search provider. */
export class DeepseekSearchProvider implements WebSearchProvider {
  readonly id = SEARCH_PROVIDER_ID

  /**
   * @param options - resolved provider settings.
   */
  constructor(readonly options: DeepseekSearchProviderOptions) {}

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
      throw new HarnessError('DeepSeek search requires an API key', 'WEB_CREDENTIAL_MISSING')
    }
    if (request.query.trim().length === 0) {
      throw new HarnessError('Search query must be non-empty', 'WEB_INVALID_REQUEST')
    }

    const endpoint = `${this.options.baseURL.replace(/\/+$/, '')}/messages`
    const body = {
      model: this.options.model,
      max_tokens: SEARCH_MAX_TOKENS,
      system: SEARCH_DIRECTIVE,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: request.query }],
        },
      ],
      tools: [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          max_uses: this.options.maxUses,
        },
      ],
      thinking: { type: 'disabled' },
    }

    const init: RequestInit = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.options.apiKey,
        'anthropic-version': ANTHROPIC_API_VERSION,
      },
      body: JSON.stringify(body),
    }
    if (signal !== undefined) init.signal = signal

    let response: Response
    try {
      response = await globalThis.fetch(endpoint, init)
    } catch (error) {
      throw new HarnessError(
        `DeepSeek search request failed: ${error instanceof Error ? error.message : String(error)}`,
        'WEB_SEARCH_FAILED',
        { cause: error },
      )
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new HarnessError(
        `DeepSeek search returned HTTP ${response.status}: ${detail.slice(0, 500)}`,
        'WEB_SEARCH_HTTP_ERROR',
      )
    }

    let data: unknown
    try {
      data = await response.json()
    } catch (error) {
      throw new HarnessError('DeepSeek search returned malformed JSON', 'WEB_SEARCH_BAD_RESPONSE', { cause: error })
    }
    return mapSearchResponse(data)
  }
}

/**
 * Map a DeepSeek Anthropic Messages response to normalized sources. Citations
 * from text blocks supply snippets; native result blocks supply URLs.
 * @param data - parsed response body.
 * @returns normalized sources, deduped by URL.
 * @throws {@link HarnessError} when the response contains no search results.
 */
export function mapSearchResponse(data: unknown): WebSearchResult {
  const blocks = isRecord(data) && Array.isArray(data.content) ? data.content : []
  const snippets = new Map<string, string>()
  const results: Array<{ readonly url: string; readonly title?: string }> = []
  let errorCode: string | undefined

  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && Array.isArray(block.citations)) {
      for (const citation of block.citations) {
        if (!isRecord(citation)) continue
        const url = typeof citation.url === 'string' ? citation.url : undefined
        const text = typeof citation.cited_text === 'string' ? citation.cited_text : undefined
        if (url !== undefined && text !== undefined && !snippets.has(url)) {
          snippets.set(url, text)
        }
      }
      continue
    }
    if (block.type !== 'web_search_tool_result') continue

    if (isRecord(block.content)) {
      const code = block.content.error_code
      if (typeof code === 'string') errorCode = code
      continue
    }
    if (!Array.isArray(block.content)) continue

    for (const item of block.content) {
      if (!isRecord(item) || item.type !== 'web_search_result') continue
      if (typeof item.url !== 'string' || item.url.length === 0) continue
      results.push({
        url: item.url,
        ...(typeof item.title === 'string' ? { title: item.title } : {}),
      })
    }
  }

  const sources: WebSearchSource[] = []
  const seen = new Set<string>()
  for (const result of results) {
    if (seen.has(result.url)) continue
    seen.add(result.url)
    const snippet = snippets.get(result.url)
    sources.push({
      url: result.url,
      ...(result.title === undefined ? {} : { title: result.title }),
      ...(snippet === undefined ? {} : { snippet }),
    })
  }

  if (sources.length === 0) {
    throw new HarnessError(
      errorCode === undefined
        ? 'DeepSeek search returned no results'
        : `DeepSeek search failed: ${errorCode}`,
      'WEB_SEARCH_NO_RESULTS',
    )
  }

  return { sources, truncated: false }
}
