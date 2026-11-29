/**
 * Local filesystem `FsProvider` plugin. It contributes to the `ctx.fs` registry
 * without owning the service.
 * @module @agent-crawler/plugins/providers/fs-local
 */

import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../../../core/error/index.ts'
import type {} from '../../../core/fs/index.ts'
import { LocalFsProvider } from './provider.ts'
import type { LocalFsOptions } from './provider.ts'

export { LOCAL_PROVIDER_ID, LocalFsProvider } from './provider.ts'
export type { LocalFsOptions } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'fs-local'

/** The filesystem seam this provider registers into. */
export const inject = ['fs']

/** Default maximum bytes returned by one read. */
export const DEFAULT_MAX_READ_BYTES = 1_000_000

/** Plugin config. */
export interface Config {
  /** Working directory for relative paths. Defaults to the process cwd. */
  cwd?: string
  /** Maximum bytes returned by one read. */
  maxReadBytes?: number
}

export const Config: z<Config> = z.object({
  cwd: z.string(),
  maxReadBytes: z.number().default(DEFAULT_MAX_READ_BYTES),
})

/**
 * Register the local filesystem provider with `ctx.fs`.
 * @param ctx - plugin context; registration is scoped to its fiber.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const options = resolveOptions(config)
  const provider = new LocalFsProvider(options)
  ctx.effect(() => ctx.fs.registerProvider(provider))
}

/** Resolve cwd and limits; invalid values fail loud. */
function resolveOptions(config: Config): LocalFsOptions {
  const cwd = resolve(config.cwd ?? process.cwd())
  const maxReadBytes = config.maxReadBytes ?? DEFAULT_MAX_READ_BYTES
  if (!Number.isInteger(maxReadBytes) || maxReadBytes < 1) {
    throw new HarnessError('maxReadBytes must be a positive integer', 'FS_INVALID_CONFIG')
  }
  return { cwd, maxReadBytes }
}
