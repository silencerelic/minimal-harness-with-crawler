/**
 * Model-facing `read` tool registration. Performs one provider stat, reads a
 * bounded window, renders line-numbered output.
 * @module @agent-crawler/plugins/tools/fs/read
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '../../../core/error/index.ts'
import { defineTool } from '../../../core/tools/index.ts'
import type {} from '../../../core/fs/index.ts'
import type {} from '../../../core/system-prompt/index.ts'
import type {} from '../../../core/tools/index.ts'

/** Default and maximum number of lines returned by one `read` call. */
export const READ_LIMIT = 2000

/** Default maximum bytes returned by one `read` call. */
export const READ_MAX_BYTES = 1_000_000

/** Prompt order slot for read guidance. */
const READ_SECTION_ORDER = 130

/** Resolved read caps after plugin config defaulting. */
export interface ReadToolCaps {
  /** Default and maximum number of lines returned by one call. */
  readonly limit: number
  /** Maximum bytes returned by one call. */
  readonly maxBytes: number
}

/**
 * Register the `read` tool and its prompt guidance.
 * @param ctx - plugin context; registrations are scoped to its fiber.
 * @param caps - configured read caps.
 */
export function applyReadTool(ctx: Context, caps: ReadToolCaps): void {
  if (!Number.isInteger(caps.limit) || caps.limit < 1) {
    throw new HarnessError('readLimit must be a positive integer', 'TOOL_FS_INVALID_CONFIG')
  }
  if (!Number.isInteger(caps.maxBytes) || caps.maxBytes < 1) {
    throw new HarnessError('readMaxBytes must be a positive integer', 'TOOL_FS_INVALID_CONFIG')
  }

  const tool = defineTool({
    name: 'read',
    description:
      'Read a UTF-8 text file. Returns numbered lines. '
      + 'Use offset and limit to page through large files.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path, absolute or relative to the agent working directory.',
        },
        offset: {
          type: 'integer',
          description: 'First line to return (1-based). Defaults to 1.',
          minimum: 1,
        },
        limit: {
          type: 'integer',
          description: `Maximum lines to return. Defaults to and is capped at ${caps.limit}.`,
          minimum: 1,
          maximum: caps.limit,
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      void exec
      const path = args.path
      if (typeof path !== 'string' || path.trim().length === 0) {
        throw new HarnessError('read requires a non-empty path', 'TOOL_INVALID_ARGS')
      }
      const offset = readPositive(args.offset, 1, 'offset')
      const limit = readPositive(args.limit, caps.limit, 'limit', caps.limit)

      const result = await ctx.fs.readFile(path)
      const lines = result.content.split('\n')
      const start = offset - 1
      const window = lines.slice(start, start + limit)

      const header = `${result.path} (${result.totalLines} lines${result.truncated ? ', truncated by provider' : ''})`
      if (window.length === 0) return `${header}\n(no lines in range)`

      const body = window.map((line, index) => `${String(offset + index).padStart(6)}\t${line}`).join('\n')
      return clip(`${header}\n${body}`, caps.maxBytes)
    },
  })

  ctx.effect(() => ctx.tools.register(tool))
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool-fs/read',
    order: READ_SECTION_ORDER,
    text:
      'Use read to inspect a file before answering questions about its contents. '
      + 'Paths may be absolute or relative to the working directory.',
  }))
}

/** Read an optional positive integer, bounded by `max` when given. */
function readPositive(value: unknown, fallback: number, name: string, max?: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new HarnessError(`${name} must be a positive integer`, 'TOOL_INVALID_ARGS')
  }
  if (max !== undefined && value > max) {
    throw new HarnessError(`${name} must be at most ${max}`, 'TOOL_INVALID_ARGS')
  }
  return value
}

/** Bound rendered output by UTF-8 bytes. */
function clip(text: string, maxBytes: number): string {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= maxBytes) return text
  const clipped = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8')
  return `${clipped}\n[output truncated to ${maxBytes} bytes]`
}
