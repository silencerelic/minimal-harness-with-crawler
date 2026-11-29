/**
 * Append-only JSONL writer for crawl data assets. One record per line keeps
 * partial results usable when a long crawl is interrupted.
 * @module @agent-crawler/crawl/jsonl
 */

import { mkdir, open, type FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { CrawlRecord } from './types.ts'

/** A small sequential JSONL writer. */
export class JsonlWriter {
  private constructor(private readonly handle: FileHandle) {}

  /**
   * Create the parent directory and open a fresh file.
   * @param path - absolute or relative JSONL path.
   * @returns an open writer.
   */
  static async open(path: string): Promise<JsonlWriter> {
    await mkdir(dirname(path), { recursive: true })
    return new JsonlWriter(await open(path, 'w'))
  }

  /**
   * Append one record and wait until it reaches the file.
   * @param record - validated crawl record.
   */
  async write(record: CrawlRecord): Promise<void> {
    await this.handle.write(`${JSON.stringify(record)}\n`)
  }

  /** Close the underlying file handle. */
  async close(): Promise<void> {
    await this.handle.close()
  }
}
