/**
 * DeepSeek `WebSearchProvider` plugin. It contributes to the `ctx.web` registry
 * without owning the service.
 * @module @agent-crawler/plugins/websearch/deepseek
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/web/index.ts'
import { DeepseekSearchProvider } from './provider.ts'
import type { DeepseekSearchProviderOptions } from './provider.ts'

export {
  ANTHROPIC_API_VERSION,
  DeepseekSearchProvider,
  SEARCH_DIRECTIVE,
  SEARCH_MAX_TOKENS,
  SEARCH_PROVIDER_ID,
  mapSearchResponse,
} from './provider.ts'
export type { DeepseekSearchProviderOptions } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-deepseek'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Default Anthropic-compatible API base URL, including `/v1`. */
export const DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic/v1'

/** Default Anthropic-format model id. */
export const DEFAULT_MODEL = 'deepseek-v4-flash'

/** Default maximum native search uses per request. */
export const DEFAULT_MAX_USES = 5

/** Plugin config. */
export interface Config {
  /** Literal API key. Takes precedence over `apiKeyEnv`. */
  apiKey?: string
  /** Environment variable that holds the API key. */
  apiKeyEnv?: string
  /** Anthropic-compatible API base URL. */
  baseURL?: string
  /** Anthropic-format model id. */
  model?: string
  /** Maximum native search uses per request. */
  maxUses?: number
}

export const Config: z<Config> = z.object({
  apiKey: z.string(),
  apiKeyEnv: z.string().default('DEEPSEEK_API_KEY'),
  baseURL: z.string().default(DEFAULT_BASE_URL),
  model: z.string().default(DEFAULT_MODEL),
  maxUses: z.number().default(DEFAULT_MAX_USES),
})

/**
 * Register the search provider with `ctx.web`.
 * @param ctx - plugin context; registration is scoped to its fiber.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const options = resolveOptions(config)
  const provider = new DeepseekSearchProvider(options)
  ctx.effect(() => ctx.web.registerSearchProvider(provider))
}

/** Resolve the credential and constants. Missing credentials fail loud. */
function resolveOptions(config: Config): DeepseekSearchProviderOptions {
  const apiKeyEnv = config.apiKeyEnv ?? 'DEEPSEEK_API_KEY'
  const apiKey = config.apiKey ?? process.env[apiKeyEnv]
  if (apiKey === undefined || apiKey.trim().length === 0) {
    throw new HarnessError(
      `DeepSeek search credential is missing; set ${apiKeyEnv} or config.apiKey`,
      'WEB_CREDENTIAL_MISSING',
    )
  }

  const model = config.model ?? DEFAULT_MODEL
  if (model.trim().length === 0) {
    throw new HarnessError('DeepSeek search model must be non-empty', 'WEB_SEARCH_INVALID_CONFIG')
  }
  const maxUses = config.maxUses ?? DEFAULT_MAX_USES
  if (!Number.isInteger(maxUses) || maxUses < 1) {
    throw new HarnessError('maxUses must be a positive integer', 'WEB_SEARCH_INVALID_CONFIG')
  }

  return {
    apiKey,
    baseURL: config.baseURL ?? DEFAULT_BASE_URL,
    model,
    maxUses,
  }
}
