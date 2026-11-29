/**
 * Brave `WebSearchProvider` plugin. It contributes to the `ctx.web` registry
 * without owning the service, giving crawl a model-free source of seeds.
 * @module @agent-crawler/plugins/websearch/brave
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/web/index.ts'
import {
  DEFAULT_BASE_URL,
  DEFAULT_COUNT,
  DEFAULT_SAFESEARCH,
  MAX_COUNT,
  SAFESEARCH_VALUES,
  BraveSearchProvider,
} from './provider.ts'
import type { BraveSearchProviderOptions, Safesearch } from './provider.ts'

export {
  BraveSearchProvider,
  DEFAULT_BASE_URL,
  DEFAULT_COUNT,
  DEFAULT_SAFESEARCH,
  MAX_COUNT,
  SAFESEARCH_VALUES,
  SEARCH_PROVIDER_ID,
  mapSearchResponse,
} from './provider.ts'
export type { BraveSearchProviderOptions, Safesearch } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-brave'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Default environment variable holding the Brave subscription token. */
export const DEFAULT_API_KEY_ENV = 'BRAVE_SEARCH_API_KEY'

/** Plugin config. */
export interface Config {
  /** Literal subscription token. Takes precedence over `apiKeyEnv`. */
  apiKey?: string
  /** Environment variable that holds the subscription token. */
  apiKeyEnv?: string
  /** Brave API base URL, including `/res/v1`. */
  baseURL?: string
  /** Default result count when a request does not bound it. */
  count?: number
  /** Adult-content filter: `off`, `moderate`, or `strict`. */
  safesearch?: string
}

export const Config: z<Config> = z.object({
  apiKey: z.string(),
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(DEFAULT_BASE_URL),
  count: z.number().default(DEFAULT_COUNT),
  safesearch: z.string().default(DEFAULT_SAFESEARCH),
})

/**
 * Register the Brave search provider with `ctx.web`.
 * @param ctx - plugin context; registration is scoped to its fiber.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const options = resolveOptions(config)
  const provider = new BraveSearchProvider(options)
  ctx.effect(() => ctx.web.registerSearchProvider(provider))
}

/** Resolve the credential and constants. Missing credentials fail loud. */
function resolveOptions(config: Config): BraveSearchProviderOptions {
  const apiKeyEnv = config.apiKeyEnv ?? DEFAULT_API_KEY_ENV
  const apiKey = config.apiKey ?? process.env[apiKeyEnv]
  if (apiKey === undefined || apiKey.trim().length === 0) {
    throw new HarnessError(
      `Brave search credential is missing; set ${apiKeyEnv} or config.apiKey`,
      'WEB_CREDENTIAL_MISSING',
    )
  }

  const baseURL = config.baseURL ?? DEFAULT_BASE_URL
  if (baseURL.trim().length === 0) {
    throw new HarnessError('Brave search baseURL must be non-empty', 'WEB_SEARCH_INVALID_CONFIG')
  }

  const count = config.count ?? DEFAULT_COUNT
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
    throw new HarnessError(
      `count must be an integer between 1 and ${MAX_COUNT}`,
      'WEB_SEARCH_INVALID_CONFIG',
    )
  }

  const safesearch = config.safesearch ?? DEFAULT_SAFESEARCH
  if (!isSafesearch(safesearch)) {
    throw new HarnessError(
      `safesearch must be one of ${SAFESEARCH_VALUES.join(', ')}`,
      'WEB_SEARCH_INVALID_CONFIG',
    )
  }

  return { apiKey, baseURL, count, safesearch }
}

/** Narrow a configured string to Brave's accepted safe-search values. */
function isSafesearch(value: string): value is Safesearch {
  return SAFESEARCH_VALUES.some((candidate) => candidate === value)
}
