/**
 * Model-facing `web_search` tool registration.
 * @module @agent-crawler/plugins/tools/web/search
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '../../../core/error/index.ts'
import { defineTool } from '../../../core/tools/index.ts'
import type {} from '../../../core/system-prompt/index.ts'
import type {} from '../../../core/tools/index.ts'
import type {} from '../../../core/web/index.ts'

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
 */
export function applyWebSearchTool(ctx: Context, maxResults: number, maxQueries: number): void {
  if (!Number.isInteger(maxResults) || maxResults < 1) {
    throw new HarnessError('searchMaxResults must be a positive integer', 'TOOL_WEB_INVALID_CONFIG')
  }
  if (!Number.isInteger(maxQueries) || maxQueries < 1) {
    throw new HarnessError('searchMaxQueries must be a positive integer', 'TOOL_WEB_INVALID_CONFIG')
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

      const sections: string[] = []
      for (const query of queries) {
        if (typeof query !== 'string' || query.trim().length === 0) {
          throw new HarnessError('Every search query must be non-empty text', 'TOOL_INVALID_ARGS')
        }
        const result = await ctx.web.search({ query, maxResults }, exec.signal)
        sections.push(renderSearch(query, result.sources, result.content, result.truncated))
      }
      return sections.join('\n\n')
    },
  })

  ctx.effect(() => ctx.tools.register(tool))
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool-web/web-search',
    order: SEARCH_SECTION_ORDER,
    text:
      'Use web_search when the answer depends on current or external information. '
      + 'Prefer specific queries, and cite the returned URLs instead of inventing them.',
  }))
}

/** Render one search outcome for the model. */
function renderSearch(
  query: string,
  sources: readonly { readonly url: string; readonly title?: string; readonly snippet?: string }[],
  content: string | undefined,
  truncated: boolean,
): string {
  const lines = [`## ${query}`]
  if (content !== undefined && content.trim().length > 0) lines.push(content)
  if (sources.length === 0) {
    lines.push('No results.')
  } else {
    sources.forEach((source, index) => {
      lines.push(`${index + 1}. ${source.title ?? source.url}`)
      lines.push(`   ${source.url}`)
      if (source.snippet !== undefined && source.snippet.length > 0) lines.push(`   ${source.snippet}`)
    })
  }
  if (truncated) lines.push('(results truncated)')
  return lines.join('\n')
}
