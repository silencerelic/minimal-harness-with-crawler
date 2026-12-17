/**
 * Model-facing web tool suite. Enablement controls registration; an enabled
 * tool remains visible when its provider is unavailable and fails with a
 * structured error at execution time.
 * @module @agent-crawler/plugins/tools/web
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '../../../core/system-prompt/index.ts'
import type {} from '../../../core/tools/index.ts'
import type {} from '../../../core/web/index.ts'
import { applyHistoricalCountGuidance } from './cutoff.ts'
import { createReviews } from './decision.ts'
import { DEFAULT_FETCH_MAX_OUTPUT_CHARS, applyWebFetchTool } from './fetch.ts'
import { WEB_SEARCH_MAX_QUERIES, WEB_SEARCH_MAX_RESULTS, applyWebSearchTool } from './search.ts'
import { researchTurns } from './research.ts'

export { DEFAULT_FETCH_MAX_OUTPUT_CHARS, applyWebFetchTool } from './fetch.ts'
export { WEB_SEARCH_MAX_QUERIES, WEB_SEARCH_MAX_RESULTS, applyWebSearchTool } from './search.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-web'

/** Services required by the web tool suite. */
export const inject = ['tools', 'web', 'systemPrompt']

/** Plugin config: which web tools to register and their bounds. */
export interface Config {
  /** Register `web_search`. Defaults to true. */
  search?: boolean
  /** Register `web_fetch`. Defaults to true. */
  fetch?: boolean
  /** Upper bound on sources returned by one search. */
  searchMaxResults?: number
  /** Upper bound on queries accepted by one search call. */
  searchMaxQueries?: number
  /** Reference repeated excerpts for the same URL within a batch. */
  searchDedupeSnippets?: boolean
  /** Maximum free text per search excerpt or provider summary. Zero disables. */
  searchSnippetChars?: number
  /** Cap on one `web_fetch` output, in characters. */
  fetchMaxChars?: number
  /** Extract readable HTML on the tool boundary. */
  fetchExtractHtml?: boolean
  /** Maximum preview body; zero makes full text the default. */
  fetchPreviewChars?: number
  /** Consecutive fetch failures per hostname before suggesting another source. */
  fetchFailureHintAfter?: number
  /** Reuse exact web observations and compact repeated excerpts within a turn. */
  reuseObservations?: boolean
  /** Maximum body per document excerpt. Positive also enables structure and image references. */
  fetchChunkChars?: number
}

export const Config: z<Config> = z.object({
  search: z.boolean().default(true),
  fetch: z.boolean().default(true),
  searchMaxResults: z.number().default(WEB_SEARCH_MAX_RESULTS),
  searchMaxQueries: z.number().default(WEB_SEARCH_MAX_QUERIES),
  searchDedupeSnippets: z.boolean().default(false),
  searchSnippetChars: z.number().default(0),
  fetchMaxChars: z.number().default(DEFAULT_FETCH_MAX_OUTPUT_CHARS),
  fetchExtractHtml: z.boolean().default(false),
  fetchPreviewChars: z.number().default(0),
  fetchFailureHintAfter: z.number().default(0),
  reuseObservations: z.boolean().default(false),
  fetchChunkChars: z.number().default(0),
})

/**
 * Register the enabled web tools and their prompt guidance.
 * @param ctx - plugin context; registrations are scoped to its fiber.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  if (config.search === false && config.fetch === false) return
  const review = createReviews(ctx)
  const research = researchTurns(ctx, config.reuseObservations === true)
  if (config.search === false) applyHistoricalCountGuidance(ctx)
  if (config.search ?? true) {
    applyWebSearchTool(
      ctx,
      config.searchMaxResults ?? WEB_SEARCH_MAX_RESULTS,
      config.searchMaxQueries ?? WEB_SEARCH_MAX_QUERIES,
      config.searchDedupeSnippets === true, review, config.searchSnippetChars ?? 0, research,
    )
  }
  if (config.fetch ?? true) {
    applyWebFetchTool(
      ctx, config.fetchMaxChars ?? DEFAULT_FETCH_MAX_OUTPUT_CHARS,
      config.fetchExtractHtml === true, config.fetchFailureHintAfter ?? 0, review, config.fetchPreviewChars ?? 0,
      research, config.fetchChunkChars ?? 0,
    )
  }
}
