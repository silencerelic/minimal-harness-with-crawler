/**
 * Filesystem seam vocabulary.
 * @module @agent-crawler/fs/types
 */

/** Metadata for one filesystem entry. */
export interface FsStat {
  /** Absolute path in the provider's execution world. */
  readonly path: string
  /** Entry kind. */
  readonly kind: 'file' | 'directory'
  /** Size in bytes; 0 for directories. */
  readonly size: number
}

/** Decoded content of one file read. */
export interface FsReadResult {
  /** Absolute path in the provider's execution world. */
  readonly path: string
  /** UTF-8 content. */
  readonly content: string
  /** Total line count of the file. */
  readonly totalLines: number
  /** True when the provider capped the returned content. */
  readonly truncated: boolean
}

/** A filesystem backend registered on `ctx.fs`. */
export interface FsProvider {
  /** Stable provider id, unique within the registry. */
  readonly id: string
  /**
   * Read entry metadata.
   * @param path - path resolved by the provider.
   * @returns entry metadata.
   */
  stat(path: string): Promise<FsStat>
  /**
   * Read a UTF-8 text file.
   * @param path - path resolved by the provider.
   * @returns decoded content.
   */
  readFile(path: string): Promise<FsReadResult>
}
