/**
 * Anonymous HTTP(S) `WebFetchProvider` plugin. It contributes to the `ctx.web`
 * registry without owning the service.
 * @module @agent-crawler/plugins/providers/web-fetch-http
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/web/index.ts'
import { HttpFetchProvider } from './provider.ts'
import type { HttpFetchOptions } from './provider.ts'

export { FETCH_PROVIDER_ID, HttpFetchProvider } from './provider.ts'
export type { HttpFetchOptions } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-fetch-http'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Default `User-Agent`: an explicit product agent, never a browser disguise. */
export const DEFAULT_USER_AGENT = 'agent-crawler-demo/0.0.0'

/** Default response byte cap. */
export const DEFAULT_MAX_RESPONSE_BYTES = 5_000_000

/** Default decoded character cap. */
export const DEFAULT_MAX_BODY_CHARS = 100_000

/** Default request timeout. */
export const DEFAULT_TIMEOUT_MS = 30_000

/** Default redirect hop cap. */
export const DEFAULT_MAX_REDIRECTS = 5

/** Plugin config: transport and size limits. */
export interface Config {
  /** Maximum response body size in bytes. */
  maxResponseBytes?: number
  /** Maximum decoded body length in characters. */
  maxBodyChars?: number
  /** Default fetch timeout in milliseconds. */
  timeoutMs?: number
  /** Maximum redirect hops. */
  maxRedirects?: number
  /** `User-Agent` header sent on every request. */
  userAgent?: string
  /** Require a public target on each hop and enable image reads. */
  publicOnly?: boolean
}

export const Config: z<Config> = z.object({
  maxResponseBytes: z.number().default(DEFAULT_MAX_RESPONSE_BYTES),
  maxBodyChars: z.number().default(DEFAULT_MAX_BODY_CHARS),
  timeoutMs: z.number().default(DEFAULT_TIMEOUT_MS),
  maxRedirects: z.number().default(DEFAULT_MAX_REDIRECTS),
  userAgent: z.string().default(DEFAULT_USER_AGENT),
  publicOnly: z.boolean().default(false),
})

/**
 * Register the HTTP(S) fetch provider with `ctx.web`.
 * @param ctx - plugin context; registration is scoped to its fiber.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const options = resolveOptions(config)
  const provider = new HttpFetchProvider(options)
  ctx.effect(() => {
    const unregister = ctx.web.registerFetchProvider(provider)
    return () => {
      unregister()
      return provider.dispose()
    }
  })
}

/** Validate limits and fill omissions. Misconfiguration fails loud. */
function resolveOptions(config: Config): HttpFetchOptions {
  const maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const maxBodyChars = config.maxBodyChars ?? DEFAULT_MAX_BODY_CHARS
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRedirects = config.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const userAgent = config.userAgent ?? DEFAULT_USER_AGENT

  for (const [name, value] of [
    ['maxResponseBytes', maxResponseBytes],
    ['maxBodyChars', maxBodyChars],
    ['timeoutMs', timeoutMs],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new HarnessError(`${name} must be a positive integer`, 'WEB_FETCH_INVALID_CONFIG')
    }
  }
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
    throw new HarnessError('maxRedirects must be a non-negative integer', 'WEB_FETCH_INVALID_CONFIG')
  }
  if (userAgent.trim().length === 0) {
    throw new HarnessError('userAgent must be non-empty', 'WEB_FETCH_INVALID_CONFIG')
  }

  return { maxResponseBytes, maxBodyChars, timeoutMs, maxRedirects, userAgent, publicOnly: config.publicOnly === true }
}
