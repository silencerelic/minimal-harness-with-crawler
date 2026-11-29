/**
 * Model-facing `web_fetch` tool registration.
 * @module @agent-crawler/plugins/tools/web/fetch
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '../../../core/error/index.ts'
import { defineTool } from '../../../core/tools/index.ts'
import type {} from '../../../core/system-prompt/index.ts'
import type {} from '../../../core/tools/index.ts'
import type {} from '../../../core/web/index.ts'

/** Default cap on one `web_fetch` output, in characters. */
export const DEFAULT_FETCH_MAX_OUTPUT_CHARS = 200_000

/** Prompt order slot for web fetch guidance. */
const FETCH_SECTION_ORDER = 120

/**
 * Register `web_fetch` and its prompt guidance.
 * @param ctx - plugin context; registrations are scoped to its fiber.
 * @param maxOutputChars - configured output cap.
 */
export function applyWebFetchTool(ctx: Context, maxOutputChars: number): void {
  if (!Number.isInteger(maxOutputChars) || maxOutputChars < 1) {
    throw new HarnessError('fetchMaxChars must be a positive integer', 'TOOL_WEB_INVALID_CONFIG')
  }

  const tool = defineTool({
    name: 'web_fetch',
    description:
      'Fetch one absolute http(s) URL and return its decoded text body. '
      + 'Use it to read a page found by web_search; non-2xx responses are returned with their status.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Absolute http(s) URL to retrieve.',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const url = args.url
      if (typeof url !== 'string' || url.trim().length === 0) {
        throw new HarnessError('web_fetch requires a non-empty url', 'TOOL_INVALID_ARGS')
      }
      const result = await ctx.web.fetch({ url }, exec.signal)
      return renderFetch(result.url, result.statusCode, result.body.content, result.truncated, maxOutputChars)
    },
  })

  ctx.effect(() => ctx.tools.register(tool))
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool-web/web-fetch',
    order: FETCH_SECTION_ORDER,
    text:
      'Use web_fetch to read a specific source when a search snippet is not enough. '
      + 'Fetch only URLs you intend to cite or quote.',
  }))
}

/** Render one fetch outcome for the model, honoring the output cap. */
function renderFetch(
  url: string,
  statusCode: number,
  content: string,
  truncated: boolean,
  maxOutputChars: number,
): string {
  let body = content
  let clipped = false
  if (body.length > maxOutputChars) {
    body = body.slice(0, maxOutputChars)
    clipped = true
  }

  const notes: string[] = []
  if (truncated) notes.push('[body truncated by the fetch provider]')
  if (clipped) notes.push(`[output truncated to ${maxOutputChars} characters]`)

  return [`${url} (HTTP ${statusCode})`, '', body, ...notes].join('\n')
}
