/**
 * Pure search-result fusion for the web seam. It normalizes URLs, dedupes
 * sources across backends, and orders them with either rank interleaving or
 * Reciprocal Rank Fusion. No provider or network access lives here.
 * @module @agent-crawler/web/fusion
 */

import { canonicalizeUrl } from '../util/url.ts'
import type { SearchExcerpt, WebSearchResult, WebSearchSource, WebSearchStrategy } from './types.ts'

/** One backend's successful contribution to a fused search. */
export interface WebSearchFusionInput {
  /** Stable provider id. */
  readonly id: string
  /** Sources in this backend's own rank order. */
  readonly sources: readonly WebSearchSource[]
}

/** Tuning for one fusion pass. */
export interface WebSearchFusionOptions {
  /** `merge` interleaves by rank; `rrf` scores by reciprocal rank. */
  readonly strategy: WebSearchStrategy
  /** RRF smoothing constant; the conventional default is 60. */
  readonly rrfK: number
  /** Final source cap; omitted keeps every fused source. */
  readonly maxResults?: number
}

interface FusionEntry {
  readonly url: string
  title?: string
  snippet?: string
  summary?: string
  readonly foundBy: string[]
  readonly observations: (SearchExcerpt & { provider: string })[]
  rankScore: number
  bestRank: number
  firstRank: number
  firstProvider: number
  titleRank: number
  snippetRank: number
  summaryRank: number
}

/**
 * Fuse successful backend outputs into one normalized result.
 * @param inputs - successful backends in configured order.
 * @param options - strategy, RRF constant, and final cap.
 * @returns fused sources with `foundBy` provenance and a final truncation flag.
 */
export function fuseSearchResults(
  inputs: readonly WebSearchFusionInput[],
  options: WebSearchFusionOptions,
): WebSearchResult {
  const entries = new Map<string, FusionEntry>()

  inputs.forEach((input, providerIndex) => {
    // A provider should already dedupe internally; keep fusion total anyway.
    const seenInProvider = new Set<string>()
    input.sources.forEach((source, rank) => {
      const url = canonicalizeUrl(source.url)
      if (url === undefined || seenInProvider.has(url)) return
      seenInProvider.add(url)

      let entry = entries.get(url)
      if (entry === undefined) {
        entry = {
          url,
          foundBy: [],
          observations: [],
          rankScore: 0,
          bestRank: rank,
          firstRank: rank,
          firstProvider: providerIndex,
          titleRank: Number.POSITIVE_INFINITY,
          snippetRank: Number.POSITIVE_INFINITY,
          summaryRank: Number.POSITIVE_INFINITY,
        }
        entries.set(url, entry)
      }

      if (!entry.foundBy.includes(input.id)) entry.foundBy.push(input.id)
      entry.observations.push({
        provider: input.id,
        ...(source.dateLabel === undefined ? {} : { dateLabel: source.dateLabel }),
        ...(source.publishedAt === undefined ? {} : { publishedAt: source.publishedAt }),
        ...(source.snippet === undefined ? {} : { snippet: source.snippet }),
      })
      if (rank < entry.bestRank) entry.bestRank = rank
      if (rank < entry.firstRank
        || (rank === entry.firstRank && providerIndex < entry.firstProvider)) {
        entry.firstRank = rank
        entry.firstProvider = providerIndex
      }

      // Keep metadata from the best-ranked occurrence seen so far.
      if (source.title !== undefined && source.title.length > 0 && rank < entry.titleRank) {
        entry.title = source.title
        entry.titleRank = rank
      }
      if (source.snippet !== undefined && source.snippet.length > 0 && rank < entry.snippetRank) {
        entry.snippet = source.snippet
        entry.snippetRank = rank
      }
      if (source.summary !== undefined && source.summary.length > 0 && rank < entry.summaryRank) {
        entry.summary = source.summary
        entry.summaryRank = rank
      }

      entry.rankScore += 1 / (options.rrfK + rank + 1)
    })
  })

  const ordered = [...entries.values()].sort(compareEntries(options.strategy))
  const limit = options.maxResults
  const truncated = limit !== undefined && ordered.length > limit
  const kept = limit === undefined ? ordered : ordered.slice(0, limit)

  return {
    sources: kept.map(toSource),
    truncated,
  }
}

/** Compare two entries for the configured strategy, deterministically. */
function compareEntries(strategy: WebSearchStrategy): (left: FusionEntry, right: FusionEntry) => number {
  if (strategy === 'merge') {
    return (left, right) => left.firstRank - right.firstRank
      || left.firstProvider - right.firstProvider
      || compareText(left.url, right.url)
  }
  return (left, right) => right.rankScore - left.rankScore
    || left.bestRank - right.bestRank
    || left.firstProvider - right.firstProvider
    || left.firstRank - right.firstRank
    || compareText(left.url, right.url)
}

/** Project one fused entry onto the public source shape. */
function toSource(entry: FusionEntry): WebSearchSource {
  return {
    url: entry.url,
    ...(entry.title === undefined ? {} : { title: entry.title }),
    ...(entry.snippet === undefined ? {} : { snippet: entry.snippet }),
    ...(entry.summary === undefined ? {} : { summary: entry.summary }),
    foundBy: entry.foundBy,
    observations: entry.observations,
  }
}

/** Compare strings without locale-dependent collation. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
