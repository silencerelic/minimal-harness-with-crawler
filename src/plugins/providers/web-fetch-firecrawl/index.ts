/**
 * Firecrawl `WebFetchProvider` plugin. It contributes to the `ctx.web` fetch
 * registry without owning the service, so crawl orchestration and provenance
 * stay in `ctx.crawl`.
 * @module @agent-crawler/plugins/providers/web-fetch-firecrawl
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/web/index.ts'
import { FirecrawlFetchProvider } from './provider.ts'
import type { FirecrawlFetchOptions } from './provider.ts'

export { FETCH_PROVIDER_ID, FirecrawlFetchProvider, mapScrapeResponse } from './provider.ts'
export type { FirecrawlFetchOptions } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-fetch-firecrawl'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Default Firecrawl API base URL, including the version prefix. */
export const DEFAULT_BASE_URL = 'https://api.firecrawl.dev/v2'

/** Default environment variable that holds the Firecrawl API key. */
export const DEFAULT_API_KEY_ENV = 'FIRECRAWL_API_KEY'

/** Default Firecrawl scrape timeout. */
export const DEFAULT_TIMEOUT_MS = 60_000

/** Default decoded body character cap. */
export const DEFAULT_MAX_BODY_CHARS = 100_000

/** Default extra delay before Firecrawl reads the page. */
export const DEFAULT_WAIT_FOR_MS = 0

/** Default cache age: 0 always requests a fresh scrape. */
export const DEFAULT_MAX_AGE_MS = 0

/** Plugin config: credential, endpoint, and scrape limits. */
export interface Config {
  /** Literal API key. Takes precedence over `apiKeyEnv`; omit for keyless access. */
  apiKey?: string
  /** Environment variable that holds the API key. */
  apiKeyEnv?: string
  /** Firecrawl API base URL, including the version prefix. */
  baseURL?: string
  /** Firecrawl scrape timeout in milliseconds. */
  timeoutMs?: number
  /** Local deadline for receiving the complete response, in milliseconds. */
  requestTimeoutMs?: number
  /** Maximum decoded body length in characters. */
  maxBodyChars?: number
  /** Let Firecrawl strip headers, navs, and footers before returning HTML. */
  onlyMainContent?: boolean
  /** Extra delay before Firecrawl reads the page, in milliseconds. */
  waitForMs?: number
  /** Cached scrape age in milliseconds; 0 always scrapes fresh. */
  maxAgeMs?: number
}

export const Config: z<Config> = z.object({
  apiKey: z.string(),
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(DEFAULT_BASE_URL),
  timeoutMs: z.number().default(DEFAULT_TIMEOUT_MS),
  requestTimeoutMs: z.number(),
  maxBodyChars: z.number().default(DEFAULT_MAX_BODY_CHARS),
  onlyMainContent: z.boolean().default(false),
  waitForMs: z.number().default(DEFAULT_WAIT_FOR_MS),
  maxAgeMs: z.number().default(DEFAULT_MAX_AGE_MS),
})

/**
 * Register the Firecrawl fetch provider with `ctx.web`.
 * @param ctx - plugin context; registration is scoped to its fiber.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const options = resolveOptions(config)
  const provider = new FirecrawlFetchProvider(options)
  ctx.effect(() => ctx.web.registerFetchProvider(provider))
}

/** Validate endpoint and limits, and resolve the optional credential. */
function resolveOptions(config: Config): FirecrawlFetchOptions {
  const apiKeyEnv = (config.apiKeyEnv ?? DEFAULT_API_KEY_ENV).trim()
  if (apiKeyEnv.length === 0) {
    throw new HarnessError('apiKeyEnv must be non-empty', 'WEB_FETCH_INVALID_CONFIG')
  }
  const literal = config.apiKey?.trim()
  const fromEnv = process.env[apiKeyEnv]?.trim()
  const apiKey = literal !== undefined && literal.length > 0
    ? literal
    : fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : undefined

  const baseURL = (config.baseURL ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(baseURL)
  } catch {
    throw new HarnessError(`baseURL must be an absolute URL: ${baseURL}`, 'WEB_FETCH_INVALID_CONFIG')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HarnessError(`baseURL must use http or https: ${baseURL}`, 'WEB_FETCH_INVALID_CONFIG')
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new HarnessError('baseURL must not contain a query or fragment', 'WEB_FETCH_INVALID_CONFIG')
  }

  const timeoutMs = integer('timeoutMs', config.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000, 300_000)
  const requestTimeoutMs = integer('requestTimeoutMs', config.requestTimeoutMs ?? timeoutMs + 5_000, timeoutMs, 305_000)
  const maxBodyChars = integer('maxBodyChars', config.maxBodyChars ?? DEFAULT_MAX_BODY_CHARS, 1, 5_000_000)
  const waitForMs = integer('waitForMs', config.waitForMs ?? DEFAULT_WAIT_FOR_MS, 0, 60_000)
  const maxAgeMs = integer('maxAgeMs', config.maxAgeMs ?? DEFAULT_MAX_AGE_MS, 0, 2_592_000_000)
  const onlyMainContent = config.onlyMainContent ?? false
  if (typeof onlyMainContent !== 'boolean') {
    throw new HarnessError('onlyMainContent must be a boolean', 'WEB_FETCH_INVALID_CONFIG')
  }

  return {
    ...(apiKey === undefined ? {} : { apiKey }),
    baseURL,
    timeoutMs,
    requestTimeoutMs,
    maxBodyChars,
    onlyMainContent,
    waitForMs,
    maxAgeMs,
  }
}

function integer(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HarnessError(
      `${name} must be an integer between ${min} and ${max}`,
      'WEB_FETCH_INVALID_CONFIG',
    )
  }
  return value
}
