/**
 * DeepSeek `LlmAdapter` plugin. It contributes to the `ctx.llm` registry without
 * owning the service.
 * @module @agent-crawler/plugins/providers/deepseek
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/llm/index.ts'
import { DeepseekAdapter } from './adapter.ts'
import type { DeepseekAdapterOptions } from './adapter.ts'

export { DeepseekAdapter } from './adapter.ts'
export type { DeepseekAdapterOptions } from './adapter.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'llm-deepseek'

/** The LLM seam this adapter registers into. */
export const inject = ['llm']

/** Default API base URL. */
export const DEFAULT_BASE_URL = 'https://api.deepseek.com'

/** Default model id. */
export const DEFAULT_MODEL = 'deepseek-chat'

/** Default environment variable holding the API key. */
export const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY'

/** Plugin config. */
export interface Config {
  /** Literal API key. Takes precedence over `apiKeyEnv`. */
  apiKey?: string
  /** Environment variable that holds the API key. */
  apiKeyEnv?: string
  /** API base URL. */
  baseURL?: string
  /** Default model id. */
  model?: string
}

export const Config: z<Config> = z.object({
  apiKey: z.string(),
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(DEFAULT_BASE_URL),
  model: z.string().default(DEFAULT_MODEL),
})

/**
 * Register the DeepSeek adapter with `ctx.llm`.
 * @param ctx - plugin context; registration is scoped to its fiber.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const options = resolveOptions(config)
  const adapter = new DeepseekAdapter(options)
  ctx.effect(() => ctx.llm.registerAdapter(adapter))
}

/** Resolve the credential and constants. Missing credentials fail loud. */
function resolveOptions(config: Config): DeepseekAdapterOptions {
  const apiKeyEnv = config.apiKeyEnv ?? DEFAULT_API_KEY_ENV
  const apiKey = config.apiKey ?? process.env[apiKeyEnv]
  if (apiKey === undefined || apiKey.trim().length === 0) {
    throw new HarnessError(
      `DeepSeek API key is missing; set ${apiKeyEnv} or config.apiKey`,
      'LLM_CREDENTIAL_MISSING',
    )
  }
  return {
    apiKey,
    baseURL: config.baseURL ?? DEFAULT_BASE_URL,
    model: config.model ?? DEFAULT_MODEL,
  }
}
