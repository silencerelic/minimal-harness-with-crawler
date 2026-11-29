/**
 * Tavily `WebSearchProvider` plugin. It contributes to the `ctx.web` search
 * registry without owning the service, giving crawl a model-free source of
 * seeds.
 * @module @agent-crawler/plugins/websearch/tavily
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/web/index.ts'
import {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_RESULTS,
  DEFAULT_SEARCH_DEPTH,
  MAX_RESULTS,
  SEARCH_DEPTH_VALUES,
  TavilySearchProvider,
} from './provider.ts'
import type { SearchDepth, TavilySearchProviderOptions } from './provider.ts'

export {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_RESULTS,
  DEFAULT_SEARCH_DEPTH,
  MAX_RESULTS,
  SEARCH_DEPTH_VALUES,
  SEARCH_PROVIDER_ID,
  TavilySearchProvider,
  mapSearchResponse,
} from './provider.ts'
export type { SearchDepth, TavilySearchProviderOptions } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-tavily'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Default environment variable that holds the Tavily API key. */
export const DEFAULT_API_KEY_ENV = 'TAVILY_API_KEY'

/** Plugin config. */
export interface Config {
  /** Literal API key. Takes precedence over `apiKeyEnv`. */
  apiKey?: string
  /** Environment variable that holds the API key. */
  apiKeyEnv?: string
  /** Tavily API base URL, without `/search`. */
  baseURL?: string
  /** Search depth: `advanced`, `basic`, `fast`, or `ultra-fast`. */
  searchDepth?: string
  /** Default result count when a request does not bound it. */
  maxResults?: number
}

export const Config: z<Config> = z.object({
  apiKey: z.string(),
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(DEFAULT_BASE_URL),
  searchDepth: z.string().default(DEFAULT_SEARCH_DEPTH),
  maxResults: z.number().default(DEFAULT_MAX_RESULTS),
})

/**
 * Register the Tavily search provider with `ctx.web`.
 * @param ctx - plugin context; registration is scoped to its fiber.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const options = resolveOptions(config)
  const provider = new TavilySearchProvider(options)
  ctx.effect(() => ctx.web.registerSearchProvider(provider))
}

/** Resolve the credential and endpoint settings. Missing credentials fail loud. */
function resolveOptions(config: Config): TavilySearchProviderOptions {
  const apiKeyEnv = (config.apiKeyEnv ?? DEFAULT_API_KEY_ENV).trim()
  if (apiKeyEnv.length === 0) {
    throw new HarnessError('apiKeyEnv must be non-empty', 'WEB_SEARCH_INVALID_CONFIG')
  }
  const literal = config.apiKey?.trim()
  const fromEnv = process.env[apiKeyEnv]?.trim()
  const apiKey = literal !== undefined && literal.length > 0
    ? literal
    : fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : undefined
  if (apiKey === undefined) {
    throw new HarnessError(
      `Tavily search credential is missing; set ${apiKeyEnv} or config.apiKey`,
      'WEB_CREDENTIAL_MISSING',
    )
  }

  const baseURL = (config.baseURL ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(baseURL)
  } catch {
    throw new HarnessError(`baseURL must be an absolute URL: ${baseURL}`, 'WEB_SEARCH_INVALID_CONFIG')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HarnessError(`baseURL must use http or https: ${baseURL}`, 'WEB_SEARCH_INVALID_CONFIG')
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new HarnessError('baseURL must not contain a query or fragment', 'WEB_SEARCH_INVALID_CONFIG')
  }

  const searchDepth = config.searchDepth ?? DEFAULT_SEARCH_DEPTH
  if (!isSearchDepth(searchDepth)) {
    throw new HarnessError(
      `searchDepth must be one of ${SEARCH_DEPTH_VALUES.join(', ')}`,
      'WEB_SEARCH_INVALID_CONFIG',
    )
  }

  const maxResults = config.maxResults ?? DEFAULT_MAX_RESULTS
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_RESULTS) {
    throw new HarnessError(
      `maxResults must be an integer between 1 and ${MAX_RESULTS}`,
      'WEB_SEARCH_INVALID_CONFIG',
    )
  }

  return { apiKey, baseURL, searchDepth, maxResults }
}

/** Narrow a configured string to Tavily's accepted search depths. */
function isSearchDepth(value: string): value is SearchDepth {
  return SEARCH_DEPTH_VALUES.some((candidate) => candidate === value)
}
