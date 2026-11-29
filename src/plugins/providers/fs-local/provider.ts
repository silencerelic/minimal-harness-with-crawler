/**
 * Local filesystem implementation of the `FsProvider` interface.
 * @module @agent-crawler/plugins/providers/fs-local/provider
 */

import { open, stat as statFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { HarnessError } from '../../../core/error/index.ts'
import type { FsProvider, FsReadResult, FsStat } from '../../../core/fs/index.ts'

/** Provider id used in `ctx.fs` configuration. */
export const LOCAL_PROVIDER_ID = 'local'

/** Resolved local provider settings. */
export interface LocalFsOptions {
  /** Absolute working directory that relative paths resolve against. */
  readonly cwd: string
  /** Maximum bytes returned by one read. */
  readonly maxReadBytes: number
}

/** Local filesystem provider. */
export class LocalFsProvider implements FsProvider {
  readonly id = LOCAL_PROVIDER_ID

  /**
   * @param options - resolved provider settings.
   */
  constructor(readonly options: LocalFsOptions) {}

  /**
   * Read entry metadata.
   * @param input - absolute or cwd-relative path.
   * @returns entry metadata.
   */
  async stat(input: string): Promise<FsStat> {
    const path = this.resolvePath(input)
    try {
      const stats = await statFile(path)
      return {
        path,
        kind: stats.isDirectory() ? 'directory' : 'file',
        size: stats.isDirectory() ? 0 : stats.size,
      }
    } catch (error) {
      throw fsError(error, path)
    }
  }

  /**
   * Read a UTF-8 text file.
   * @param input - absolute or cwd-relative path.
   * @returns decoded content.
   */
  async readFile(input: string): Promise<FsReadResult> {
    const path = this.resolvePath(input)

    let size: number
    try {
      const stats = await statFile(path)
      if (!stats.isFile()) {
        throw new HarnessError(`Not a regular file: ${path}`, 'FS_NOT_A_FILE')
      }
      size = stats.size
    } catch (error) {
      throw fsError(error, path)
    }

    const length = Math.min(size, this.options.maxReadBytes)
    try {
      const handle = await open(path, 'r')
      try {
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, 0)
        const content = buffer.subarray(0, bytesRead).toString('utf8')
        return {
          path,
          content,
          totalLines: countLines(content),
          truncated: size > bytesRead,
        }
      } finally {
        await handle.close()
      }
    } catch (error) {
      throw fsError(error, path)
    }
  }

  private resolvePath(input: string): string {
    if (typeof input !== 'string' || input.trim().length === 0) {
      throw new HarnessError('Filesystem path must be non-empty text', 'FS_INVALID_PATH')
    }
    return resolve(this.options.cwd, input)
  }
}

/** Count lines, treating an empty file as zero lines. */
function countLines(content: string): number {
  return content.length === 0 ? 0 : content.split('\n').length
}

/** Map an errno failure onto a stable harness error. */
function fsError(error: unknown, path: string): HarnessError {
  if (error instanceof HarnessError) return error
  const code = isErrno(error) ? error.code : undefined
  switch (code) {
    case 'ENOENT':
      return new HarnessError(`No such file or directory: ${path}`, 'FS_NOT_FOUND', { cause: error })
    case 'EACCES':
    case 'EPERM':
      return new HarnessError(`Permission denied: ${path}`, 'FS_PERMISSION_DENIED', { cause: error })
    case 'EISDIR':
      return new HarnessError(`Expected a file but found a directory: ${path}`, 'FS_NOT_A_FILE', { cause: error })
    default:
      return new HarnessError(
        `Filesystem operation failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
        'FS_IO_ERROR',
        { cause: error },
      )
  }
}

function isErrno(value: unknown): value is NodeJS.ErrnoException {
  return typeof value === 'object' && value !== null && 'code' in value
}
