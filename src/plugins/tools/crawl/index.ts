/**
 * Model-facing `crawl_topic` tool. It delegates the crawl budget and storage
 * to `ctx.crawl` and returns a compact summary plus the dataset path.
 * @module @agent-crawler/plugins/tools/crawl
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_CRAWL_QUERIES } from '../../../core/crawl/index.ts'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/system-prompt/index.ts'
import { defineTool } from '../../../core/tools/index.ts'
import type {} from '../../../core/tools/index.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-crawl'

/** Services required by the crawl tool. */
export const inject = ['tools', 'crawl', 'systemPrompt']

/** Default number of source links included in the tool result. */
export const DEFAULT_SUMMARY_SOURCES = 5

/** Prompt order slot for crawl guidance. */
const CRAWL_SECTION_ORDER = 140

/** Plugin config. */
export interface Config {
  /** Maximum source links listed in the tool result. */
  summarySources?: number
}

export const Config: z<Config> = z.object({
  summarySources: z.number().default(DEFAULT_SUMMARY_SOURCES),
})

/**
 * Register `crawl_topic` and its prompt guidance.
 * @param ctx - plugin context; registrations are scoped to its fiber.
 * @param config - resolved summary limits.
 */
export function apply(ctx: Context, config: Config): void {
  const summarySources = config.summarySources ?? DEFAULT_SUMMARY_SOURCES
  if (!Number.isInteger(summarySources) || summarySources < 1 || summarySources > 20) {
    throw new HarnessError('summarySources must be an integer between 1 and 20', 'TOOL_CRAWL_INVALID_CONFIG')
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'crawl_topic',
    description:
      'Run a bounded multi-page crawl for one topic. It searches, follows same-site links, '
      + 'extracts page text, and writes a JSONL dataset with source provenance. '
      + 'Pass `queries` to expand slang, nicknames, or memes into searchable formulations. '
      + 'Returns the dataset path and the strongest source URLs.',
    parameters: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          description: 'The subject to crawl, for example a game title or product name.',
        },
        queries: {
          type: 'array',
          description:
            'Optional final search queries, most important first. Use 2-4 expanded '
            + 'formulations when the topic is slang, a nickname, or a meme; include the '
            + 'canonical name and its source wording. They replace the rule-generated queries.',
          items: { type: 'string' },
          minItems: 1,
          maxItems: MAX_CRAWL_QUERIES,
        },
      },
      required: ['topic'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const topic = args.topic
      if (typeof topic !== 'string' || topic.trim().length === 0) {
        throw new HarnessError('crawl_topic needs a non-empty topic', 'TOOL_INVALID_ARGS')
      }

      const rawQueries = args.queries
      let queries: string[] | undefined
      if (rawQueries !== undefined) {
        if (!Array.isArray(rawQueries) || rawQueries.length === 0) {
          throw new HarnessError('crawl_topic queries must be a non-empty list', 'TOOL_INVALID_ARGS')
        }
        if (rawQueries.length > MAX_CRAWL_QUERIES) {
          throw new HarnessError(
            `crawl_topic queries accepts at most ${MAX_CRAWL_QUERIES} entries`,
            'TOOL_INVALID_ARGS',
          )
        }
        queries = rawQueries.map((query) => {
          if (typeof query !== 'string' || query.trim().length === 0) {
            throw new HarnessError('Every crawl_topic query must be non-empty text', 'TOOL_INVALID_ARGS')
          }
          return query.trim()
        })
      }

      const result = await ctx.crawl.run({
        topic,
        ...(queries === undefined ? {} : { queries }),
      }, exec.signal)
      const lines = [
        `Crawled ${result.documents} page(s) for "${result.topic}".`,
        `Dataset: ${result.datasetPath}`,
        `Queries: ${result.queries.join(' | ')}`,
        `Failures: ${result.failures.length + result.searchFailures.length}`,
      ]
      const sources = result.sources.slice(0, summarySources)
      if (sources.length > 0) {
        lines.push('', 'Sources:')
        sources.forEach((source, index) => {
          lines.push(`${index + 1}. ${source.title ?? source.url}`)
          lines.push(`   ${source.url}`)
        })
      }
      return lines.join('\n')
    },
  })))

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool-crawl/topic',
    order: CRAWL_SECTION_ORDER,
    text:
      'Use crawl_topic when the user needs broad or multi-page research on a topic. '
      + 'Provide `queries` when the topic is slang, a nickname, or a meme: include the '
      + 'canonical name and source wording instead of repeating the surface phrase. '
      + 'It writes a reusable JSONL dataset and returns its path; use read to inspect it. '
      + 'Use web_search for quick lookups and web_fetch for a single known URL.',
  }))
}
