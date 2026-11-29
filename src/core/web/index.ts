/**
 * Service Definition for the web access seam (`ctx.web`). Providers register
 * here; consumers call `search()` / `fetch()` and never import a provider.
 * @module @agent-crawler/web
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../error/index.ts'
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProviderSelection,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
} from './types.ts'

export type {
  WebFetchBody,
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProviderSelection,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    web: WebRuntime
  }
}

/** Plugin config: optional explicit provider ids for each capability. */
export interface Config {
  /** Search provider id. Omitted = auto-select when exactly one is usable. */
  searchProvider?: string
  /** Fetch provider id. Omitted = auto-select when exactly one is usable. */
  fetchProvider?: string
}

/** Web access service, registered as `ctx.web`. */
export class WebRuntime extends Service {
  static Config: z<Config> = z.object({
    searchProvider: z.string(),
    fetchProvider: z.string(),
  })

  private readonly searchProviders = new Map<string, WebSearchProvider>()
  private readonly fetchProviders = new Map<string, WebFetchProvider>()
  private searchProviderId: string | undefined
  private fetchProviderId: string | undefined

  /**
   * @param ctx - the owning plugin context.
   * @param config - resolved provider selection.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'web')
    this.searchProviderId = config.searchProvider
    this.fetchProviderId = config.fetchProvider
  }

  /**
   * Register a search provider.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters it.
   */
  registerSearchProvider(provider: WebSearchProvider): () => void {
    if (!provider.id) {
      throw new HarnessError('Web search provider id must be non-empty', 'WEB_INVALID_PROVIDER')
    }
    if (this.searchProviders.has(provider.id)) {
      throw new HarnessError(`Web search provider "${provider.id}" is already registered`, 'WEB_DUPLICATE_PROVIDER')
    }
    this.searchProviders.set(provider.id, provider)
    return () => {
      if (this.searchProviders.get(provider.id) === provider) this.searchProviders.delete(provider.id)
    }
  }

  /**
   * Register a fetch provider.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters it.
   */
  registerFetchProvider(provider: WebFetchProvider): () => void {
    if (!provider.id) {
      throw new HarnessError('Web fetch provider id must be non-empty', 'WEB_INVALID_PROVIDER')
    }
    if (this.fetchProviders.has(provider.id)) {
      throw new HarnessError(`Web fetch provider "${provider.id}" is already registered`, 'WEB_DUPLICATE_PROVIDER')
    }
    this.fetchProviders.set(provider.id, provider)
    return () => {
      if (this.fetchProviders.get(provider.id) === provider) this.fetchProviders.delete(provider.id)
    }
  }

  /**
   * List registered search providers and their selection state.
   * @returns one entry per provider, in registration order.
   */
  listSearchProviders(): readonly WebProviderSelection[] {
    return [...this.searchProviders.values()].map((provider) => ({
      id: provider.id,
      selected: provider.id === this.searchProviderId,
      available: provider.available(),
    }))
  }

  /**
   * List registered fetch providers and their selection state.
   * @returns one entry per provider, in registration order.
   */
  listFetchProviders(): readonly WebProviderSelection[] {
    return [...this.fetchProviders.values()].map((provider) => ({
      id: provider.id,
      selected: provider.id === this.fetchProviderId,
      available: provider.available(),
    }))
  }

  /**
   * Select a registered, usable search provider for subsequent calls.
   * @param id - provider id to select.
   */
  selectSearchProvider(id: string): void {
    this.searchProviderId = this.resolveSelection(this.searchProviders, id, 'search')
  }

  /**
   * Select a registered, usable fetch provider for subsequent calls.
   * @param id - provider id to select.
   */
  selectFetchProvider(id: string): void {
    this.fetchProviderId = this.resolveSelection(this.fetchProviders, id, 'fetch')
  }

  /**
   * Validate a runtime selection and return the normalized id.
   * @param registry - registered providers.
   * @param id - requested provider id.
   * @param kind - capability name for error messages.
   * @returns the trimmed provider id.
   */
  private resolveSelection<T extends { readonly id: string; available(): boolean }>(
    registry: ReadonlyMap<string, T>,
    id: string,
    kind: 'search' | 'fetch',
  ): string {
    const normalized = id.trim()
    if (normalized.length === 0) {
      throw new HarnessError(`Web ${kind} provider id must be non-empty`, 'WEB_INVALID_PROVIDER')
    }
    const provider = registry.get(normalized)
    if (!provider) {
      throw new HarnessError(
        `Web ${kind} provider "${normalized}" is not registered`,
        'WEB_PROVIDER_NOT_FOUND',
      )
    }
    if (!provider.available()) {
      throw new HarnessError(
        `Web ${kind} provider "${normalized}" is not usable`,
        'WEB_PROVIDER_UNAVAILABLE',
      )
    }
    return normalized
  }

  /**
   * Run one search through the selected provider.
   * @param request - query and optional result bound.
   * @param signal - cancellation forwarded to the provider.
   * @returns normalized results, capped to `request.maxResults`.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    if (request.query.trim().length === 0) {
      throw new HarnessError('Search query must be non-empty', 'WEB_INVALID_REQUEST')
    }
    if (request.maxResults !== undefined && (!Number.isInteger(request.maxResults) || request.maxResults < 1)) {
      throw new HarnessError('maxResults must be a positive integer', 'WEB_INVALID_REQUEST')
    }

    const provider = this.resolveProvider(this.searchProviders, this.searchProviderId, 'search')
    const result = await provider.search(request, signal)
    const limit = request.maxResults
    if (limit !== undefined && result.sources.length > limit) {
      return { ...result, sources: result.sources.slice(0, limit), truncated: true }
    }
    return result
  }

  /**
   * Retrieve one URL through the selected provider.
   * @param request - the URL to fetch.
   * @param signal - cancellation forwarded to the provider.
   * @returns the normalized resource.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    if (request.url.trim().length === 0) {
      throw new HarnessError('Fetch URL must be non-empty', 'WEB_INVALID_REQUEST')
    }
    const provider = this.resolveProvider(this.fetchProviders, this.fetchProviderId, 'fetch')
    return provider.fetch(request, signal)
  }

  private resolveProvider<T extends { readonly id: string; available(): boolean }>(
    registry: ReadonlyMap<string, T>,
    configuredId: string | undefined,
    kind: 'search' | 'fetch',
  ): T {
    if (configuredId !== undefined) {
      const provider = registry.get(configuredId)
      if (!provider) {
        throw new HarnessError(
          `Configured web ${kind} provider "${configuredId}" is not registered`,
          'WEB_PROVIDER_NOT_FOUND',
        )
      }
      if (!provider.available()) {
        throw new HarnessError(
          `Configured web ${kind} provider "${configuredId}" is not usable`,
          'WEB_PROVIDER_UNAVAILABLE',
        )
      }
      return provider
    }

    const usable = [...registry.values()].filter((provider) => provider.available())
    if (usable.length === 1) return usable[0]!
    if (usable.length === 0) {
      throw new HarnessError(`No web ${kind} provider is usable`, 'WEB_NO_PROVIDER')
    }
    throw new HarnessError(
      `Multiple web ${kind} providers are usable; configure one id explicitly`,
      'WEB_AMBIGUOUS_PROVIDER',
    )
  }
}

export default WebRuntime
