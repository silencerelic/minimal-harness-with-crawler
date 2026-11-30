/**
 * Service Definition for the web access seam (`ctx.web`). Providers register
 * here; consumers call `search()` / `fetch()` and never import a provider.
 * One configured search id runs a single backend; several ids fuse their
 * results in parallel through the strategies in `./fusion.ts`.
 * @module @agent-crawler/web
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../error/index.ts'
import { mapLimit } from '../util/concurrency.ts'
import { fuseSearchResults } from './fusion.ts'
import type { WebSearchFusionInput } from './fusion.ts'
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProviderSelection,
  WebSearchBackendOutcome,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchStrategy,
} from './types.ts'

export type {
  WebFetchBody,
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProviderSelection,
  WebSearchBackendOutcome,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
  WebSearchStrategy,
} from './types.ts'
export type { WebSearchFusionInput, WebSearchFusionOptions } from './fusion.ts'
export { fuseSearchResults } from './fusion.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    web: WebRuntime
  }
}

/** Default strategy for a fused search. */
export const DEFAULT_SEARCH_STRATEGY: WebSearchStrategy = 'rrf'

/** Default RRF smoothing constant. */
export const DEFAULT_SEARCH_RRF_K = 60

/** Default per-backend search timeout in milliseconds. */
export const DEFAULT_SEARCH_TIMEOUT_MS = 30_000

/** Default candidates requested from each backend before fusion. */
export const DEFAULT_SEARCH_CANDIDATE_LIMIT = 10

/** Plugin config: explicit search selection and fetch provider id. */
export interface Config {
  /** Single search provider id. Mutually exclusive with `searchProviders`. */
  searchProvider?: string
  /**
   * Fused search provider ids, in configuration order. Mutually exclusive
   * with `searchProvider`; two or more ids enable fusion.
   */
  searchProviders?: string[]
  /** `merge` or `rrf`. Defaults to `rrf`. */
  searchStrategy?: string
  /** RRF smoothing constant. Defaults to 60. */
  searchRrfK?: number
  /** Maximum concurrent backend calls. Defaults to the active provider count. */
  searchConcurrency?: number
  /** Per-backend timeout in milliseconds. Defaults to 30000. */
  searchTimeoutMs?: number
  /** Candidates requested from each backend before fusion. Defaults to 10. */
  searchCandidateLimit?: number
  /** Fetch provider id. Omitted = auto-select when exactly one is usable. */
  fetchProvider?: string
}

/** Fully resolved service configuration. */
interface ResolvedConfig {
  readonly searchProviderIds: readonly string[]
  readonly searchStrategy: WebSearchStrategy
  readonly searchRrfK: number
  readonly searchConcurrency: number | undefined
  readonly searchTimeoutMs: number
  readonly searchCandidateLimit: number
  readonly fetchProviderId: string | undefined
}

type SearchCallOutcome =
  | { readonly id: string; readonly ok: true; readonly result: WebSearchResult }
  | { readonly id: string; readonly ok: false; readonly error: unknown }

/** Web access service, registered as `ctx.web`. */
export class WebRuntime extends Service {
  static Config: z<Config> = z.object({
    searchProvider: z.string(),
    searchProviders: z.array(z.string()),
    searchStrategy: z.string(),
    searchRrfK: z.number(),
    searchConcurrency: z.number(),
    searchTimeoutMs: z.number(),
    searchCandidateLimit: z.number(),
    fetchProvider: z.string(),
  })

  private readonly searchProviders = new Map<string, WebSearchProvider>()
  private readonly fetchProviders = new Map<string, WebFetchProvider>()
  private searchProviderIds: string[]
  private readonly searchStrategy: WebSearchStrategy
  private readonly searchRrfK: number
  private readonly searchConcurrency: number | undefined
  private readonly searchTimeoutMs: number
  private readonly searchCandidateLimit: number
  private fetchProviderId: string | undefined

  /**
   * @param ctx - the owning plugin context.
   * @param config - resolved provider selection and fusion tuning.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'web')
    const resolved = resolveConfig(config)
    this.searchProviderIds = [...resolved.searchProviderIds]
    this.searchStrategy = resolved.searchStrategy
    this.searchRrfK = resolved.searchRrfK
    this.searchConcurrency = resolved.searchConcurrency
    this.searchTimeoutMs = resolved.searchTimeoutMs
    this.searchCandidateLimit = resolved.searchCandidateLimit
    this.fetchProviderId = resolved.fetchProviderId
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
      selected: this.searchProviderIds.includes(provider.id),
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
   * Report the active search selection for diagnostics.
   * @returns the selected ids in order and the fusion strategy.
   */
  searchSelection(): { readonly ids: readonly string[]; readonly strategy: WebSearchStrategy } {
    return { ids: [...this.searchProviderIds], strategy: this.searchStrategy }
  }

  /**
   * Select one registered, usable search provider for subsequent calls.
   * @param id - provider id to select.
   */
  selectSearchProvider(id: string): void {
    this.selectSearchProviders([id])
  }

  /**
   * Select a fused search provider list for subsequent calls.
   * @param ids - registered, usable provider ids in fusion order.
   */
  selectSearchProviders(ids: readonly string[]): void {
    if (ids.length === 0) {
      throw new HarnessError('At least one web search provider id is required', 'WEB_INVALID_PROVIDER')
    }
    const normalized: string[] = []
    const seen = new Set<string>()
    for (const id of ids) {
      const value = this.resolveSelection(this.searchProviders, id, 'search')
      if (seen.has(value)) {
        throw new HarnessError(
          `Web search provider "${value}" is listed more than once`,
          'WEB_INVALID_PROVIDER',
        )
      }
      seen.add(value)
      normalized.push(value)
    }
    this.searchProviderIds = normalized
  }

  /**
   * Select a registered, usable fetch provider for subsequent calls.
   * @param id - provider id to select.
   */
  selectFetchProvider(id: string): void {
    this.fetchProviderId = this.resolveSelection(this.fetchProviders, id, 'fetch')
  }

  /**
   * Validate configured ids against the live registries. Intended to run once
   * the plugin tree is fully mounted so a typo fails at startup, not mid-turn.
   */
  validate(): void {
    for (const id of this.searchProviderIds) {
      this.resolveProvider(this.searchProviders, id, 'search')
    }
    if (this.fetchProviderId !== undefined) {
      this.resolveProvider(this.fetchProviders, this.fetchProviderId, 'fetch')
    }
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
   * Run one search through the selected provider or fused provider list.
   * @param request - query and optional result bound.
   * @param signal - cancellation forwarded to every provider.
   * @returns normalized results, capped to `request.maxResults`.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    validateSearchRequest(request)
    if (this.searchProviderIds.length > 1) {
      return this.searchFused(request, signal)
    }

    const provider = this.resolveProvider(this.searchProviders, this.searchProviderIds[0], 'search')
    const result = await this.callProvider(provider, request, signal)
    return capSources(result, request.maxResults)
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

  private async searchFused(
    request: WebSearchRequest,
    signal: AbortSignal | undefined,
  ): Promise<WebSearchResult> {
    const providers = this.searchProviderIds.map((id) =>
      this.resolveProvider(this.searchProviders, id, 'search'))
    const candidateLimit = Math.max(request.maxResults ?? 0, this.searchCandidateLimit)
    const concurrency = Math.min(this.searchConcurrency ?? providers.length, providers.length)

    const outcomes = await mapLimit(providers, concurrency, async (provider): Promise<SearchCallOutcome> => {
      try {
        const result = await this.callProvider(
          provider,
          { ...request, maxResults: candidateLimit },
          signal,
        )
        return { id: provider.id, ok: true, result }
      } catch (error) {
        if (signal?.aborted === true) throw error
        return { id: provider.id, ok: false, error }
      }
    })

    const successes = outcomes.filter(
      (outcome): outcome is Extract<SearchCallOutcome, { ok: true }> => outcome.ok,
    )
    if (successes.length === 0) throw aggregateSearchFailure(outcomes)

    const inputs: WebSearchFusionInput[] = successes.map((outcome) => ({
      id: outcome.id,
      sources: outcome.result.sources,
    }))
    const fused = fuseSearchResults(inputs, request.maxResults === undefined
      ? { strategy: this.searchStrategy, rrfK: this.searchRrfK }
      : { strategy: this.searchStrategy, rrfK: this.searchRrfK, maxResults: request.maxResults })

    if (fused.sources.length === 0) {
      throw new HarnessError(
        'No web search backend returned usable sources',
        'WEB_SEARCH_NO_RESULTS',
      )
    }

    return { ...fused, backends: outcomes.map(toBackendOutcome) }
  }

  /**
   * Call one backend under a per-request timeout and the caller's signal.
   * Caller cancellation is rethrown unchanged; a timeout becomes a stable
   * `WEB_SEARCH_TIMEOUT` failure.
   */
  private async callProvider(
    provider: WebSearchProvider,
    request: WebSearchRequest,
    signal: AbortSignal | undefined,
  ): Promise<WebSearchResult> {
    const timeout = AbortSignal.timeout(this.searchTimeoutMs)
    const composed = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    try {
      return await provider.search(request, composed)
    } catch (error) {
      if (signal?.aborted === true) throw error
      if (timeout.aborted) {
        throw new HarnessError(
          `Web search provider "${provider.id}" timed out after ${this.searchTimeoutMs}ms`,
          'WEB_SEARCH_TIMEOUT',
          { cause: error },
        )
      }
      throw error
    }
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

/** Validate request fields before any provider is resolved. */
function validateSearchRequest(request: WebSearchRequest): void {
  if (request.query.trim().length === 0) {
    throw new HarnessError('Search query must be non-empty', 'WEB_INVALID_REQUEST')
  }
  if (request.maxResults !== undefined
    && (!Number.isInteger(request.maxResults) || request.maxResults < 1)) {
    throw new HarnessError('maxResults must be a positive integer', 'WEB_INVALID_REQUEST')
  }
}

/** Apply the final source cap and mark truncation. */
function capSources(result: WebSearchResult, limit: number | undefined): WebSearchResult {
  if (limit === undefined || result.sources.length <= limit) return result
  return { ...result, sources: result.sources.slice(0, limit), truncated: true }
}

/** Aggregate every failed backend into one stable error. */
function aggregateSearchFailure(outcomes: readonly SearchCallOutcome[]): HarnessError {
  const failures = outcomes.filter(
    (outcome): outcome is Extract<SearchCallOutcome, { ok: false }> => !outcome.ok,
  )
  const allNoResults = failures.every(
    (outcome) => errorCode(outcome.error) === 'WEB_SEARCH_NO_RESULTS',
  )
  const details = failures.map((outcome) => {
    const code = errorCode(outcome.error)
    return `${outcome.id}: ${code ?? errorMessage(outcome.error)}`
  }).join('; ')
  return new HarnessError(
    allNoResults
      ? 'No web search backend returned results'
      : `All web search backends failed: ${details}`,
    allNoResults ? 'WEB_SEARCH_NO_RESULTS' : 'WEB_SEARCH_ALL_FAILED',
    { cause: new AggregateError(failures.map((outcome) => outcome.error), 'Web search backends failed') },
  )
}

/** Project one call outcome into model-facing backend diagnostics. */
function toBackendOutcome(outcome: SearchCallOutcome): WebSearchBackendOutcome {
  if (outcome.ok) {
    return {
      id: outcome.id,
      ok: true,
      sourceCount: outcome.result.sources.length,
      truncated: outcome.result.truncated,
    }
  }
  const code = errorCode(outcome.error)
  const message = truncate(errorMessage(outcome.error), 500)
  return {
    id: outcome.id,
    ok: false,
    sourceCount: 0,
    truncated: false,
    ...(code === undefined ? {} : { errorCode: code }),
    ...(message.length === 0 ? {} : { error: message }),
  }
}

function errorCode(error: unknown): string | undefined {
  return error instanceof HarnessError ? error.code : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value
}

/** Resolve config defaults and reject contradictions at activation. */
function resolveConfig(config: Config): ResolvedConfig {
  const single = config.searchProvider === undefined
    ? undefined
    : configuredId('searchProvider', config.searchProvider)
  // An omitted array field materializes as []; treat it as "no fused list".
  const list = config.searchProviders === undefined || config.searchProviders.length === 0
    ? undefined
    : config.searchProviders.map((id) => configuredId('searchProviders', id))
  if (single !== undefined && list !== undefined) {
    throw new HarnessError(
      'searchProvider and searchProviders are mutually exclusive',
      'WEB_INVALID_CONFIG',
    )
  }

  let searchProviderIds: string[] = []
  if (list !== undefined) {
    const seen = new Set<string>()
    for (const id of list) {
      if (seen.has(id)) {
        throw new HarnessError(
          `searchProviders contains "${id}" more than once`,
          'WEB_INVALID_CONFIG',
        )
      }
      seen.add(id)
    }
    searchProviderIds = list
  } else if (single !== undefined) {
    searchProviderIds = [single]
  }

  const strategy = config.searchStrategy ?? DEFAULT_SEARCH_STRATEGY
  if (!isSearchStrategy(strategy)) {
    throw new HarnessError(
      `searchStrategy must be "merge" or "rrf", received "${strategy}"`,
      'WEB_INVALID_CONFIG',
    )
  }
  const searchRrfK = positiveInteger('searchRrfK', config.searchRrfK ?? DEFAULT_SEARCH_RRF_K)
  const searchConcurrency = config.searchConcurrency === undefined
    ? undefined
    : positiveInteger('searchConcurrency', config.searchConcurrency)
  const searchTimeoutMs = positiveInteger(
    'searchTimeoutMs',
    config.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS,
  )
  const searchCandidateLimit = positiveInteger(
    'searchCandidateLimit',
    config.searchCandidateLimit ?? DEFAULT_SEARCH_CANDIDATE_LIMIT,
  )
  const fetchProviderId = config.fetchProvider === undefined
    ? undefined
    : configuredId('fetchProvider', config.fetchProvider)

  return {
    searchProviderIds,
    searchStrategy: strategy,
    searchRrfK,
    searchConcurrency,
    searchTimeoutMs,
    searchCandidateLimit,
    fetchProviderId,
  }
}

function configuredId(name: string, value: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new HarnessError(`${name} must be non-empty`, 'WEB_INVALID_CONFIG')
  }
  return trimmed
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new HarnessError(`${name} must be a positive integer`, 'WEB_INVALID_CONFIG')
  }
  return value
}

function isSearchStrategy(value: string): value is WebSearchStrategy {
  return value === 'merge' || value === 'rrf'
}

export default WebRuntime
