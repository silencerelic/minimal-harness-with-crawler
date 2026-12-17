/**
 * DeepSeek `LlmAdapter` plugin. It contributes to the `ctx.llm` registry without
 * owning the service.
 * @module @agent-crawler/plugins/providers/deepseek
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/llm/index.ts'
import type { GenerationDefaults } from '../openai-compatible/adapter.ts'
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
export const DEFAULT_MODEL = 'deepseek-flash'

/** Default environment variable holding the API key. */
export const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY'

/** Plugin config. */
export interface Config extends GenerationDefaults {
  /** Literal API key. Takes precedence over `apiKeyEnv`. */
  apiKey?: string
  /** Environment variable that holds the API key. */
  apiKeyEnv?: string
  /** API base URL. */
  baseURL?: string
  /** Default model id. */
  model?: string
  /** Enable image content parts for a vision-capable model. Defaults to false. */
  images?: boolean
  /** Use SSE on the wire. Defaults to true. */
  stream?: boolean
  /** Delays in milliseconds for HTTP 502, 503 and 504. */
  gatewayRetryDelaysMs?: number[]
}

const generation = {
  temperature: z.number(),
  maxTokens: z.number(),
  reasoningEffort: z.string(),
}

export const Config: z<Config> = z.object({
  ...generation,
  research: z.object(generation),
  final: z.object(generation),
  apiKey: z.string(),
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(DEFAULT_BASE_URL),
  model: z.string().default(DEFAULT_MODEL),
  images: z.boolean(),
  stream: z.boolean().default(true),
  gatewayRetryDelaysMs: z.array(z.number()).default([]),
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
    supportsImages: config.images === true,
    stream: config.stream ?? true,
    gatewayRetryDelaysMs: config.gatewayRetryDelaysMs ?? [],
    ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
    ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
    ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
    ...(config.research === undefined ? {} : { research: config.research }),
    ...(config.final === undefined ? {} : { final: config.final }),
  }
}
