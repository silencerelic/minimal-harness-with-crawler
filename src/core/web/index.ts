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
import { inspectFetch } from '../extract/quality.ts'
import { mapLimit } from '../util/concurrency.ts'
import { fuseSearchResults } from './fusion.ts'
import type { WebSearchFusionInput } from './fusion.ts'
import type {
  WebFetchBackendOutcome,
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
  SearchExcerpt,
  WebFetchBackendOutcome,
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

/** Plugin config: explicit search selection and fetch provider ids. */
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
  /** Single fetch provider id. Mutually exclusive with `fetchProviders`. */
  fetchProvider?: string
  /**
   * Ordered fetch fallback chain. Each provider is tried in order and the
   * next one runs when the previous attempt fails. Omitted = auto-select
   * when exactly one provider is usable.
   */
  fetchProviders?: string[]
  /** Advance on empty or thin content, 429, or a target 5xx as well as provider errors. */
  fetchFallbackOnUnusable?: boolean
  /** Minimum remaining research time for a recommended network fallback. Zero disables. */
  fetchFallbackMinRemainingMs?: number
}

/** Fully resolved service configuration. */
interface ResolvedConfig {
  readonly searchProviderIds: readonly string[]
  readonly searchStrategy: WebSearchStrategy
  readonly searchRrfK: number
  readonly searchConcurrency: number | undefined
  readonly searchTimeoutMs: number
  readonly searchCandidateLimit: number
  readonly fetchProviderIds: readonly string[]
}

type SearchCallOutcome =
  | { readonly id: string; readonly ok: true; readonly result: WebSearchResult; readonly fetchedAt: string }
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
    fetchProviders: z.array(z.string()),
    fetchFallbackOnUnusable: z.boolean(),
    fetchFallbackMinRemainingMs: z.number(),
  })

  private readonly fetchFallbackOnUnusable: boolean
  private readonly fetchFallbackMinRemainingMs: number
  private readonly searchProviders = new Map<string, WebSearchProvider>()
  private readonly fetchProviders = new Map<string, WebFetchProvider>()
  private searchProviderIds: string[]
  private readonly searchStrategy: WebSearchStrategy
  private readonly searchRrfK: number
  private readonly searchConcurrency: number | undefined
  private readonly searchTimeoutMs: number
  private readonly searchCandidateLimit: number
  private fetchProviderIds: string[]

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
    this.fetchProviderIds = [...resolved.fetchProviderIds]
    this.fetchFallbackOnUnusable = config.fetchFallbackOnUnusable === true
    this.fetchFallbackMinRemainingMs = config.fetchFallbackMinRemainingMs ?? 0
    if (!Number.isSafeInteger(this.fetchFallbackMinRemainingMs) || this.fetchFallbackMinRemainingMs < 0) {
      throw new HarnessError('fetchFallbackMinRemainingMs must be a nonnegative integer', 'WEB_INVALID_CONFIG')
    }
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
      selected: this.fetchProviderIds.includes(provider.id),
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
   * Report the active fetch selection for diagnostics.
   * @returns selected ids in attempt order.
   */
  fetchSelection(): { readonly ids: readonly string[] } {
    return { ids: [...this.fetchProviderIds] }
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
   * Select one registered, usable fetch provider for subsequent calls.
   * @param id - provider id to select.
   */
  selectFetchProvider(id: string): void {
    this.selectFetchProviders([id])
  }

  /**
   * Select an ordered fetch fallback chain for subsequent calls.
   * @param ids - registered, usable provider ids in attempt order.
   */
  selectFetchProviders(ids: readonly string[]): void {
    if (ids.length === 0) {
      throw new HarnessError('At least one web fetch provider id is required', 'WEB_INVALID_PROVIDER')
    }
    const normalized: string[] = []
    const seen = new Set<string>()
    for (const id of ids) {
      const value = this.resolveSelection(this.fetchProviders, id, 'fetch')
      if (seen.has(value)) {
        throw new HarnessError(
          `Web fetch provider "${value}" is listed more than once`,
          'WEB_INVALID_PROVIDER',
        )
      }
      seen.add(value)
      normalized.push(value)
    }
    this.fetchProviderIds = normalized
  }

  /**
   * Validate configured ids against the live registries. Intended to run once
   * the plugin tree is fully mounted so a typo fails at startup, not mid-turn.
   */
  validate(): void {
    for (const id of this.searchProviderIds) {
      this.resolveProvider(this.searchProviders, id, 'search')
    }
    for (const id of this.fetchProviderIds) {
      this.resolveProvider(this.fetchProviders, id, 'fetch')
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
   * Retrieve one URL through a selected provider or ordered fallback chain.
   * Caller cancellation, invalid URLs and target access limits end the chain.
   * @param request - the URL to fetch.
   * @param signal - cancellation forwarded to the provider.
   * @returns the normalized resource, with chain provenance when several ids
   *   are configured.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    if (request.url.trim().length === 0) {
      throw new HarnessError('Fetch URL must be non-empty', 'WEB_INVALID_REQUEST')
    }
    if (request.image === true) {
      const providers = [...this.fetchProviders.values()].filter(provider =>
        provider.supportsImages === true && provider.available())
      if (providers.length !== 1) {
        throw new HarnessError('Configure exactly one available provider for image reads', 'WEB_IMAGE_PROVIDER_UNAVAILABLE')
      }
      return providers[0]!.fetch(request, signal)
    }
    const providers = this.fetchProviderIds.length === 0
      ? [this.resolveProvider(this.fetchProviders, undefined, 'fetch')]
      : this.fetchProviderIds.map((id) => this.resolveProvider(this.fetchProviders, id, 'fetch'))
    if (providers.length === 1) return providers[0]!.fetch(request, signal)

    const outcomes: WebFetchBackendOutcome[] = []
    let lastError: unknown
    let unusable: { result: WebFetchResult; provider: string } | undefined
    for (const provider of providers) {
      try {
        signal?.throwIfAborted()
        if (outcomes.length > 0 && request.researchDeadline !== undefined
          && request.researchDeadline - Date.now() < this.fetchFallbackMinRemainingMs) {
          outcomes.push({ id: provider.id, ok: false, errorCode: 'WEB_FETCH_INSUFFICIENT_TIME' })
          break
        }
        const result = await provider.fetch(request, signal)
        if (this.fetchFallbackOnUnusable) {
          const quality = inspectFetch(result)
          if (quality.status === 'empty' || quality.status === 'thin'
            || quality.status === 'rate_limited' || result.statusCode >= 500) {
            unusable ??= { result, provider: provider.id }
            outcomes.push({ id: provider.id, ok: false, errorCode: `WEB_FETCH_${quality.status.toUpperCase()}`,
              ...(quality.detail === undefined ? {} : { error: quality.detail }) })
            continue
          }
          // A backup 4xx or access interstitial does not supersede a primary response.
          if (unusable !== undefined && (quality.status === 'http_error'
            || quality.status === 'verification' || quality.status === 'login_required')) {
            outcomes.push({ id: provider.id, ok: false, errorCode: `WEB_FETCH_${quality.status.toUpperCase()}` })
            // Explicit target access restrictions are terminal for this request.
            break
          }
        }
        return {
          ...result,
          fetchedBy: provider.id,
          backends: [...outcomes, { id: provider.id, ok: true }],
        }
      } catch (error) {
        if (signal?.aborted === true) throw error
        const code = errorCode(error)
        if (code === 'WEB_INVALID_URL' && unusable === undefined) throw error
        outcomes.push({
          id: provider.id,
          ok: false,
          ...(code === undefined ? {} : { errorCode: code }),
          error: truncate(errorMessage(error), 240),
        })
        lastError = error
        if (code === 'WEB_INVALID_URL') break
      }
    }
    if (unusable !== undefined) {
      return { ...unusable.result, fetchedBy: unusable.provider, backends: outcomes }
    }
    throw aggregateFetchFailure(outcomes, lastError)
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
        return { id: provider.id, ok: true, result, fetchedAt: new Date().toISOString() }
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

/** Aggregate every failed fetch attempt into one stable error. */
function aggregateFetchFailure(
  outcomes: readonly WebFetchBackendOutcome[],
  cause: unknown,
): HarnessError {
  const details = outcomes
    .map((outcome) => `${outcome.id}: ${outcome.errorCode ?? 'failed'}`)
    .join('; ')
  return new HarnessError(
    `All web fetch providers failed: ${details}`,
    'WEB_FETCH_ALL_FAILED',
    { cause },
  )
}

/** Project one call outcome into model-facing backend diagnostics. */
function toBackendOutcome(outcome: SearchCallOutcome): WebSearchBackendOutcome {
  if (outcome.ok) {
    return {
      id: outcome.id,
      ok: true,
      fetchedAt: outcome.fetchedAt,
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
  const fetchSingle = config.fetchProvider === undefined
    ? undefined
    : configuredId('fetchProvider', config.fetchProvider)
  // An omitted array field materializes as []; treat it as "no fetch chain".
  const fetchList = config.fetchProviders === undefined || config.fetchProviders.length === 0
    ? undefined
    : config.fetchProviders.map((id) => configuredId('fetchProviders', id))
  if (fetchSingle !== undefined && fetchList !== undefined) {
    throw new HarnessError(
      'fetchProvider and fetchProviders are mutually exclusive',
      'WEB_INVALID_CONFIG',
    )
  }

  let fetchProviderIds: string[] = []
  if (fetchList !== undefined) {
    const seen = new Set<string>()
    for (const id of fetchList) {
      if (seen.has(id)) {
        throw new HarnessError(
          `fetchProviders contains "${id}" more than once`,
          'WEB_INVALID_CONFIG',
        )
      }
      seen.add(id)
    }
    fetchProviderIds = fetchList
  } else if (fetchSingle !== undefined) {
    fetchProviderIds = [fetchSingle]
  }

  return {
    searchProviderIds,
    searchStrategy: strategy,
    searchRrfK,
    searchConcurrency,
    searchTimeoutMs,
    searchCandidateLimit,
    fetchProviderIds,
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
