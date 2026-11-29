/**
 * Model-facing filesystem tools over `ctx.fs`. This milestone ships `read`
 * only; `write`, `edit`, and search are separate config flags for later
 * milestones.
 * @module @agent-crawler/plugins/tools/fs
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '../../../core/fs/index.ts'
import type {} from '../../../core/system-prompt/index.ts'
import type {} from '../../../core/tools/index.ts'
import { READ_LIMIT, READ_MAX_BYTES, applyReadTool } from './read.ts'

export { READ_LIMIT, READ_MAX_BYTES, applyReadTool } from './read.ts'
export type { ReadToolCaps } from './read.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-fs'

/** Services required by the filesystem tool suite. */
export const inject = ['tools', 'fs', 'systemPrompt']

/** Plugin config. */
export interface Config {
  /** Register `read` and its guidance. Defaults to true. */
  read?: boolean
  /** Default and maximum number of lines returned by one `read`. */
  readLimit?: number
  /** Maximum bytes returned by one `read`. */
  readMaxBytes?: number
}

export const Config: z<Config> = z.object({
  read: z.boolean().default(true),
  readLimit: z.number().default(READ_LIMIT),
  readMaxBytes: z.number().default(READ_MAX_BYTES),
})

/**
 * Register the selected filesystem tools.
 * @param ctx - plugin context; registrations are scoped to its fiber.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  if (config.read ?? true) {
    applyReadTool(ctx, {
      limit: config.readLimit ?? READ_LIMIT,
      maxBytes: config.readMaxBytes ?? READ_MAX_BYTES,
    })
  }
}
