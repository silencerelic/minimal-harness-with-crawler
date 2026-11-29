/**
 * Service Definition for the filesystem seam (`ctx.fs`). Providers register
 * here; tool packages call `stat()` / `readFile()` and never import a concrete
 * backend.
 * @module @agent-crawler/fs
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../error/index.ts'
import type { FsProvider, FsReadResult, FsStat } from './types.ts'

export type { FsProvider, FsReadResult, FsStat } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    fs: FileSystem
  }
}

/** Plugin config: optional explicit provider id. */
export interface Config {
  /** Provider id. Omitted = auto-select when exactly one is registered. */
  provider?: string
}

/** Filesystem service, registered as `ctx.fs`. */
export class FileSystem extends Service {
  static Config: z<Config> = z.object({
    provider: z.string(),
  })

  private readonly providers = new Map<string, FsProvider>()
  private readonly providerId: string | undefined

  /**
   * @param ctx - the owning plugin context.
   * @param config - resolved provider selection.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'fs')
    this.providerId = config.provider
  }

  /**
   * Register a filesystem provider.
   * @param provider - the backend; its `id` is the registry key.
   * @returns the disposer that unregisters it.
   */
  registerProvider(provider: FsProvider): () => void {
    if (!provider.id) {
      throw new HarnessError('Filesystem provider id must be non-empty', 'FS_INVALID_PROVIDER')
    }
    if (this.providers.has(provider.id)) {
      throw new HarnessError(`Filesystem provider "${provider.id}" is already registered`, 'FS_DUPLICATE_PROVIDER')
    }
    this.providers.set(provider.id, provider)
    return () => {
      if (this.providers.get(provider.id) === provider) this.providers.delete(provider.id)
    }
  }

  /**
   * Read entry metadata through the selected provider.
   * @param path - path resolved by the provider.
   * @returns entry metadata.
   */
  stat(path: string): Promise<FsStat> {
    return this.resolveProvider().stat(path)
  }

  /**
   * Read a UTF-8 text file through the selected provider.
   * @param path - path resolved by the provider.
   * @returns decoded content.
   */
  readFile(path: string): Promise<FsReadResult> {
    return this.resolveProvider().readFile(path)
  }

  private resolveProvider(): FsProvider {
    if (this.providerId !== undefined) {
      const provider = this.providers.get(this.providerId)
      if (!provider) {
        throw new HarnessError(
          `Configured filesystem provider "${this.providerId}" is not registered`,
          'FS_PROVIDER_NOT_FOUND',
        )
      }
      return provider
    }
    if (this.providers.size === 1) return [...this.providers.values()][0]!
    if (this.providers.size === 0) {
      throw new HarnessError('No filesystem provider is registered', 'FS_NO_PROVIDER')
    }
    throw new HarnessError(
      `Multiple filesystem providers are registered (${[...this.providers.keys()].join(', ')}); configure one id`,
      'FS_AMBIGUOUS_PROVIDER',
    )
  }
}

export default FileSystem
