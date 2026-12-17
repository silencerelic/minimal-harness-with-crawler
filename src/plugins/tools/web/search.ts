/**
 * Model-facing `web_search` tool registration.
 * @module @agent-crawler/plugins/tools/web/search
 */

import type { Context } from '@deepseek-ai/cordis'
import { applyHistoricalCountGuidance, cutoffDays } from './cutoff.ts'
import { createReviews, type CountReading } from './decision.ts'
import { countEvidence } from './evidence.ts'
import { HarnessError } from '../../../core/error/index.ts'
import { defineTool } from '../../../core/tools/index.ts'
import type {} from '../../../core/system-prompt/index.ts'
import type {} from '../../../core/tools/index.ts'
import type { WebSearchBackendOutcome, WebSearchResult } from '../../../core/web/index.ts'
import { researchNote, type ResearchFor } from './research.ts'

/** Default upper bound on queries in one `web_search` call. */
export const WEB_SEARCH_MAX_QUERIES = 3

/** Default upper bound on sources returned by one `web_search` call. */
export const WEB_SEARCH_MAX_RESULTS = 8

/** Prompt order slot for web search guidance. */
const SEARCH_SECTION_ORDER = 110

/**
 * Register `web_search` and its prompt guidance.
 * @param ctx - plugin context; registrations are scoped to its fiber.
 * @param maxResults - configured source bound.
 * @param maxQueries - configured query bound.
 * @param dedupeSnippets - reference identical excerpts within this batch.
 * @param review - shared turn-local count review.
 * @param snippetChars - model-visible text limit per excerpt or provider summary.
 */
export function applyWebSearchTool(
  ctx: Context, maxResults: number, maxQueries: number, dedupeSnippets = false,
  review = createReviews(ctx), snippetChars = 0, research: ResearchFor = () => undefined,
): void {
  if (!Number.isInteger(maxResults) || maxResults < 1) {
    throw new HarnessError('searchMaxResults must be a positive integer', 'TOOL_WEB_INVALID_CONFIG')
  }
  if (!Number.isInteger(maxQueries) || maxQueries < 1) {
    throw new HarnessError('searchMaxQueries must be a positive integer', 'TOOL_WEB_INVALID_CONFIG')
  }
  if (!Number.isSafeInteger(snippetChars) || snippetChars < 0) {
    throw new HarnessError('searchSnippetChars must be a nonnegative integer', 'TOOL_WEB_INVALID_CONFIG')
  }

  const tool = defineTool({
    name: 'web_search',
    description:
      'Search the web for current information. Pass one or more focused queries; '
      + 'each result lists source URLs that can be cited or read with web_fetch.',
    parameters: {
      type: 'object',
      properties: {
        queries: {
          type: 'array',
          description: 'One or more search queries, most important first.',
          items: { type: 'string' },
          minItems: 1,
          maxItems: maxQueries,
        },
      },
      required: ['queries'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const queries = args.queries
      if (!Array.isArray(queries) || queries.length === 0) {
        throw new HarnessError('web_search requires at least one query', 'TOOL_INVALID_ARGS')
      }
      if (queries.length > maxQueries) {
        throw new HarnessError(`web_search accepts at most ${maxQueries} queries`, 'TOOL_INVALID_ARGS')
      }

      const validQueries = queries.map((query: unknown) => {
        if (typeof query !== 'string' || query.trim().length === 0) {
          throw new HarnessError('Every search query must be non-empty text', 'TOOL_INVALID_ARGS')
        }
        return query
      })
      const sections: string[] = []
      const turn = research(exec.agent.sessionId)
      const days = cutoffDays(exec.question)
      const readings: CountReading[] = []
      const provider = days ? ctx.web.searchSelection().ids[0] : undefined
      const seen = dedupeSnippets ? new Map<string, number>() : undefined
      for (const query of validQueries) {
        let result: WebSearchResult
        let received: string | undefined
        let note = ''
        try {
          exec.signal.throwIfAborted()
          const request = { query, maxResults }
          if (turn === undefined) {
            result = await ctx.web.search(request, exec.signal)
          } else {
            const key = JSON.stringify([ctx.web.searchSelection(), query.trim()])
            const observation = await turn.searches.get(key, () => ctx.web.search(request, exec.signal),
              value => value.sources.length > 0 && !value.backends?.some(backend => !backend.ok))
            result = observation.value
            received = observation.fetchedAt
            note = researchNote(observation.durationMs, observation.reused, exec.researchDeadline)
          }
        } catch (error) {
          // Keep earlier observations in the same tool/result if the batch ends early.
          if (!sections.length) throw error
          const reason = exec.signal.aborted ? 'cancelled' : error instanceof HarnessError ? error.code : 'failed'
          sections.push(`## ${query}\n[search incomplete: ${reason}. Remaining queries were not run.]`)
          break
        }
        sections.push(renderSearch(query, result, sections.length + 1, seen, days, readings, provider, snippetChars,
          received, turn === undefined ? undefined : fields => turn.seenExcerpt(fields, exec.toolCallId)) + note)
      }
      return sections.join('\n\n') + review(exec.agent.sessionId, days, readings)
    },
  })

  ctx.effect(() => ctx.tools.register(tool))
  applyHistoricalCountGuidance(ctx)
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool-web/web-search',
    order: SEARCH_SECTION_ORDER,
    text:
      'Use web_search for current or external information. Search result dates describe the source observation or provider label.',
  }))
}

/** Render one search outcome for the model. */
function renderSearch(
  query: string, result: WebSearchResult, position: number, seen: Map<string, number> | undefined,
  days: readonly string[] | undefined, readings: CountReading[], provider: string | undefined,
  snippetChars: number,
  received = new Date().toISOString(),
  seenAcrossCalls?: (fields: readonly (string | undefined)[]) => string | undefined,
): string {
  const lines = [`## ${query}`]
  const receipts = result.backends?.flatMap(backend =>
    backend.fetchedAt === undefined ? [] : [`${backend.id} ${backend.fetchedAt}`])
  lines.push(`fetchedAt (search observation only): ${receipts?.length ? receipts.join(', ') : received}`)
  if (result.content !== undefined && result.content.trim().length > 0) {
    lines.push(snippetChars ? previewExcerpt(result.content, snippetChars) : result.content)
  }
  if (result.sources.length === 0) {
    lines.push('No results.')
  } else {
    result.sources.forEach((source, index) => {
      lines.push(`${index + 1}. ${source.title ?? source.url}`)
      if (source.title !== undefined && source.title !== source.url) lines.push(`   ${source.url}`)
      if (source.foundBy !== undefined && source.foundBy.length > 1) {
        lines.push(`   via ${source.foundBy.join(' + ')}`)
      }
      // Only combine identical excerpts. One URL can have several dated versions.
      const excerpts = new Map<string, string[]>()
      const positionsByExcerpt = new Map<string, number[]>()
      const records: string[] = []
      for (const item of source.observations ?? [{ ...source, provider: '' }]) {
        const excerpt = item.snippet ?? ''
        if (days) {
          const positions = positionsByExcerpt.get(excerpt) ?? []
          records.push(...countEvidence(days, {
            sourceType: 'search_snippet', url: source.url, text: excerpt,
            provider: item.provider || provider, dateLabel: item.dateLabel, publishedAt: item.publishedAt,
            fetchedAt: item.provider ? result.backends?.find(row => row.id === item.provider)?.fetchedAt : received,
          }, readings, positions))
          positionsByExcerpt.set(excerpt, positions)
        }
        const labels = excerpts.get(excerpt) ?? []
        const date = item.dateLabel === undefined ? '' : `date label: ${item.dateLabel}`
        const published = item.publishedAt === undefined || item.publishedAt === item.dateLabel
          ? '' : `publication label: ${item.publishedAt}`
        const label = [item.provider, date, published].filter(Boolean).join(' ')
        if (label) labels.push(label)
        excerpts.set(excerpt, labels)
      }
      for (const [snippet, labels] of excerpts) {
        if (labels.length) lines.push(`   [${labels.join(' | ')}]`)
        if (!snippet) continue
        let excerpt = snippetChars ? previewExcerpt(snippet, snippetChars, positionsByExcerpt.get(snippet)) : snippet
        const previousCall = seenAcrossCalls?.([source.url, source.title, snippet, ...labels])
        if (previousCall !== undefined) {
          const reference = `[same excerpt as search call ${previousCall} for this URL]`
          if (reference.length < excerpt.length) excerpt = reference
        } else if (seen) {
          const key = JSON.stringify([source.url, excerpt])
          const first = seen.get(key)
          if (first === undefined) {
            seen.set(key, position)
          } else {
            const reference = `[same excerpt as query ${first} for this URL]`
            if (reference.length < excerpt.length) excerpt = reference
          }
        }
        lines.push(`   ${excerpt}`)
      }
      lines.push(...records)
    })
  }
  const failures = result.backends?.filter((backend) => !backend.ok) ?? []
  if (failures.length > 0 && result.backends !== undefined) {
    lines.push(
      `(partial: ${failures.length}/${result.backends.length} search backends failed: `
      + `${failures.map(renderBackendFailure).join(', ')})`,
    )
  }
  if (result.truncated) lines.push('(results truncated)')
  return lines.join('\n')
}

/** Render one failed backend without leaking a full provider payload. */
function renderBackendFailure(backend: WebSearchBackendOutcome): string {
  const code = backend.errorCode === undefined ? '' : ` ${backend.errorCode}`
  const detail = backend.error === undefined ? '' : `: ${clip(backend.error, 160)}`
  return `${backend.id}${code}${detail}`
}

function clip(value: string, limit: number): string {
  const singleLine = value.replace(/\s+/g, ' ').trim()
  return singleLine.length > limit ? `${singleLine.slice(0, limit)}…` : singleLine
}

function previewExcerpt(value: string, limit: number, positions?: readonly number[]): string {
  if (value.length <= limit) return value
  // Keep room for nearby text when the first count falls beyond the opening.
  const position = positions?.[0]
  if (position !== undefined && limit >= 300 && position > limit - 80) {
    const start = Math.max(0, position - Math.floor(limit / 3))
    return `[…] ${value.slice(start, start + limit)}${start + limit < value.length ? ' […]' : ''}`
  }
  return `${value.slice(0, limit)} […]`
}
