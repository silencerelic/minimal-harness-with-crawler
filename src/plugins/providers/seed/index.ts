/**
 * Seed (Doubao) `LlmAdapter` plugin. It contributes to the `ctx.llm` registry
 * without owning the service, and talks to Volcengine Ark's OpenAI-compatible
 * chat-completions endpoint.
 * @module @agent-crawler/plugins/providers/seed
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/llm/index.ts'
import { SeedAdapter } from './adapter.ts'
import type { SeedAdapterOptions } from './adapter.ts'

export { SeedAdapter } from './adapter.ts'
export type { SeedAdapterOptions } from './adapter.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'llm-seed'

/** The LLM seam this adapter registers into. */
export const inject = ['llm']

/** Default Ark API base URL, including the version prefix. */
export const DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3'

/** Default environment variable holding the Ark API key. */
export const DEFAULT_API_KEY_ENV = 'ARK_API_KEY'

/** Plugin config. */
export interface Config {
  /** Literal API key. Takes precedence over `apiKeyEnv`. */
  apiKey?: string
  /** Environment variable that holds the API key. */
  apiKeyEnv?: string
  /** Ark API base URL. */
  baseURL?: string
  /** Ark model or endpoint id. Required: Ark has no provider-wide default. */
  model?: string
}

export const Config: z<Config> = z.object({
  apiKey: z.string(),
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(DEFAULT_BASE_URL),
  model: z.string(),
})

/**
 * Register the Seed adapter with `ctx.llm`.
 * @param ctx - plugin context; registration is scoped to its fiber.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const options = resolveOptions(config)
  const adapter = new SeedAdapter(options)
  ctx.effect(() => ctx.llm.registerAdapter(adapter))
}

/** Resolve the credential and model. Missing values fail loud at mount time. */
function resolveOptions(config: Config): SeedAdapterOptions {
  const apiKeyEnv = config.apiKeyEnv ?? DEFAULT_API_KEY_ENV
  const apiKey = config.apiKey ?? process.env[apiKeyEnv]
  if (apiKey === undefined || apiKey.trim().length === 0) {
    throw new HarnessError(
      `Seed API key is missing; set ${apiKeyEnv} or config.apiKey`,
      'LLM_CREDENTIAL_MISSING',
    )
  }
  const model = config.model?.trim()
  if (model === undefined || model.length === 0) {
    throw new HarnessError(
      'Seed model is missing; set config.model to an Ark model or endpoint id',
      'LLM_MODEL_MISSING',
    )
  }
  return {
    apiKey,
    baseURL: config.baseURL ?? DEFAULT_BASE_URL,
    model,
  }
}
