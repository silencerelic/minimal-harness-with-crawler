import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '../core/error/index.ts'
import { defineTool } from '../core/tools/index.ts'
import type { BenchOutput } from './bench.ts'

const MAX_FILES = 100
const MAX_FILE_BYTES = 12 * 1024 * 1024

interface Config {
  readonly cwd: string
  readonly outputs: BenchOutput[]
  readonly sanitize: (text: string) => string
}

export const benchOutput = {
  name: 'bench-output',
  inject: ['tools'],
  apply(ctx: Context, config: Config): void {
    const files = new Map<string, number>()
    let bytes = 0
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'write_file',
      description: 'Create a new UTF-8 text file in the task working directory and submit it as a benchmark artifact.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative output path, such as reports/result.txt.' },
          text: { type: 'string', description: 'File contents.' },
          content: { type: 'string', description: 'Short, nonblank file description for the submission.' },
        },
        required: ['path', 'text', 'content'],
        additionalProperties: false,
      },
      async execute(args) {
        const { path, text, content } = args
        if (typeof path !== 'string' || !path.trim() || isAbsolute(path) ||
          path.includes('\\') || path.includes('\0') || path.split('/').some((part) => !part || part === '.' || part === '..') ||
          typeof text !== 'string' || typeof content !== 'string' || !content.trim()) {
          throw new HarnessError('write_file requires a relative file path, text, and a nonblank description', 'BENCH_OUTPUT_INVALID')
        }
        if (config.sanitize(path) !== path) {
          throw new HarnessError('Output path contains sensitive task data', 'BENCH_OUTPUT_INVALID')
        }
        const safeText = config.sanitize(text)
        const size = Buffer.byteLength(safeText)
        if (files.has(path) || files.size >= MAX_FILES || bytes + size > MAX_FILE_BYTES) {
          throw new HarnessError('Output path already used or submission file limits exceeded', 'BENCH_OUTPUT_LIMIT')
        }
        files.set(path, size)
        bytes += size
        try {
          const root = await realpath(config.cwd)
          const parts = path.split('/')
          const filename = parts.pop()!
          let directory = root
          for (const part of parts) {
            directory = join(directory, part)
            await mkdir(directory, { recursive: true })
            if (await realpath(directory) !== directory) {
              throw new HarnessError('Output directories must not be symbolic links', 'BENCH_OUTPUT_INVALID')
            }
          }
          await writeFile(join(directory, filename), safeText, { encoding: 'utf8', flag: 'wx' })
        } catch (error) {
          files.delete(path)
          bytes -= size
          throw error
        }
        config.outputs.push({ path, content: config.sanitize(content).trim() })
        return `Wrote ${path}`
      },
    })))
  },
}
