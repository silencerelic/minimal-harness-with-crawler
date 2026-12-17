import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/web/index.ts'
import { SerperSearchProvider } from './provider.ts'
import type { SerperSearchOptions } from './provider.ts'

const DEFAULT_PROVIDER_ID = 'serper'
const DEFAULT_API_KEY_ENV = 'SERPER_API_KEY'
const DEFAULT_BASE_URL = 'https://google.serper.dev'
const DEFAULT_MAX_RESULTS = 10
const MAX_RESULTS = 100

export const name = 'web-search-serper'
export const inject = ['web']

export interface Config {
  id?: string
  apiKey?: string
  apiKeyEnv?: string
  baseURL?: string
  maxResults?: number
}

export const Config: z<Config> = z.object({
  id: z.string().default(DEFAULT_PROVIDER_ID),
  apiKey: z.string(),
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(DEFAULT_BASE_URL),
  maxResults: z.number().default(DEFAULT_MAX_RESULTS),
})

export function apply(ctx: Context, config: Config): void {
  const provider = new SerperSearchProvider(resolveOptions(config))
  ctx.effect(() => ctx.web.registerSearchProvider(provider))
}

function resolveOptions(config: Config): SerperSearchOptions {
  const id = (config.id ?? DEFAULT_PROVIDER_ID).trim()
  const apiKeyEnv = (config.apiKeyEnv ?? DEFAULT_API_KEY_ENV).trim()
  if (!id || /[\s,]/.test(id)) {
    throw new HarnessError('Serper id must be non-empty and contain no whitespace or commas', 'WEB_SEARCH_INVALID_CONFIG')
  }
  if (!apiKeyEnv) {
    throw new HarnessError('Serper apiKeyEnv must be non-empty', 'WEB_SEARCH_INVALID_CONFIG')
  }

  const baseURL = (config.baseURL ?? DEFAULT_BASE_URL).trim()
  const url = URL.parse(baseURL)
  if (
    !url || (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username || url.password || url.href.includes('?') || url.href.includes('#')
  ) {
    throw new HarnessError(
      'Serper baseURL must be an absolute HTTP(S) URL without credentials, query or fragment',
      'WEB_SEARCH_INVALID_CONFIG',
    )
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/search`

  const maxResults = config.maxResults ?? DEFAULT_MAX_RESULTS
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_RESULTS) {
    throw new HarnessError(
      `Serper maxResults must be an integer between 1 and ${MAX_RESULTS}`,
      'WEB_SEARCH_INVALID_CONFIG',
    )
  }

  const apiKey = config.apiKey?.trim() || process.env[apiKeyEnv]?.trim()
  if (!apiKey) {
    throw new HarnessError(
      `Serper search credential is missing; set ${apiKeyEnv} or config.apiKey`,
      'WEB_CREDENTIAL_MISSING',
    )
  }

  return { id, apiKey, endpoint: url.href, maxResults, resultLimit: MAX_RESULTS }
}
