/**
 * One-shot image attachment for the launcher. Reads a local PNG/JPEG/WebP/GIF,
 * validates its signature and size, and converts it into an `ImageBlock`.
 * @module @agent-crawler/app/image
 */

import { readFile, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { HarnessError } from '../core/error/index.ts'
import type { ImageBlock } from '../core/llm/index.ts'
import { detectImageMediaType } from '../core/util/image.ts'

/** Maximum source file size accepted for one image attachment. */
export const MAX_IMAGE_BYTES = 10_000_000

/**
 * Read and validate one image file.
 * @param path - image path, resolved against the process cwd.
 * @returns a base64 image block ready for a user message.
 * @throws {@link HarnessError} when the file is unreadable, empty, too large,
 *   or not a supported image.
 */
export async function readImage(path: string): Promise<ImageBlock> {
  const absolute = resolve(path)
  let size: number
  try {
    size = (await stat(absolute)).size
  } catch (error) {
    throw new HarnessError(
      `Cannot read image ${absolute}: ${error instanceof Error ? error.message : String(error)}`,
      'CLI_IMAGE_READ',
      { cause: error },
    )
  }
  if (size === 0) throw new HarnessError(`Image ${absolute} is empty`, 'CLI_IMAGE_EMPTY')
  if (size > MAX_IMAGE_BYTES) {
    throw new HarnessError(
      `Image ${absolute} is ${size} bytes; the limit is ${MAX_IMAGE_BYTES}`,
      'CLI_IMAGE_TOO_LARGE',
    )
  }
  let data: Buffer
  try {
    data = await readFile(absolute)
  } catch (error) {
    throw new HarnessError(
      `Cannot read image ${absolute}: ${error instanceof Error ? error.message : String(error)}`,
      'CLI_IMAGE_READ',
      { cause: error },
    )
  }
  if (data.byteLength === 0) throw new HarnessError(`Image ${absolute} is empty`, 'CLI_IMAGE_EMPTY')
  if (data.byteLength > MAX_IMAGE_BYTES) {
    throw new HarnessError(
      `Image ${absolute} is ${data.byteLength} bytes; the limit is ${MAX_IMAGE_BYTES}`,
      'CLI_IMAGE_TOO_LARGE',
    )
  }
  const mediaType = detectImageMediaType(data)
  if (mediaType === undefined) {
    throw new HarnessError(
      `Unsupported image type ${absolute}; use PNG, JPEG, WebP, or GIF`,
      'CLI_IMAGE_TYPE',
    )
  }
  return {
    type: 'image',
    mediaType,
    data: data.toString('base64'),
    name: basename(absolute),
  }
}

/** One text/attachment split produced from a pasted or dropped path. */
export interface ExtractedImages {
  /** Remaining text with recognized image paths removed. */
  readonly text: string
  /** Images loaded from the recognized paths, in input order. */
  readonly images: readonly ImageBlock[]
}

/** File extensions considered for drag-and-drop attachment. */
const IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif)$/i

/**
 * Find and load image paths in one input line. Quoted paths and `file://` URLs
 * are accepted, so dragging a file into the terminal can attach it directly.
 * Tokens that are not readable images stay in the returned text.
 * @param input - one input line, possibly containing one or more image paths.
 * @returns remaining text and loaded images.
 */
export async function extractImagePaths(input: string): Promise<ExtractedImages> {
  const trimmed = input.trim()
  const unquoted = stripQuotes(trimmed)
  const whole = await tryReadCandidate(unquoted)
  if (whole !== undefined) return { text: '', images: [whole] }

  const found: Array<{ start: number; end: number; image: ImageBlock }> = []
  for (const token of tokenize(input)) {
    const image = await tryReadCandidate(token.value)
    if (image !== undefined) found.push({ start: token.start, end: token.end, image })
  }
  if (found.length === 0) return { text: input, images: [] }

  let text = ''
  let cursor = 0
  for (const item of found) {
    text += input.slice(cursor, item.start)
    cursor = item.end
  }
  text += input.slice(cursor)
  return {
    text: text.replace(/[ \t]{2,}/g, ' ').trim(),
    images: found.map((item) => item.image),
  }
}

/** Try to read one candidate path; non-images and missing files are ignored. */
async function tryReadCandidate(value: string): Promise<ImageBlock | undefined> {
  const path = filePathOf(value)
  if (!IMAGE_EXTENSION.test(path)) return undefined
  try {
    return await readImage(path)
  } catch {
    return undefined
  }
}

/** Convert a `file://` token to a filesystem path. */
function filePathOf(value: string): string {
  if (!value.startsWith('file://')) return value
  try {
    const url = new URL(value)
    return url.protocol === 'file:' ? decodeURIComponent(url.pathname) : value
  } catch {
    return value
  }
}

/** Remove one matching pair of surrounding quotes. */
function stripQuotes(value: string): string {
  if (value.length >= 2 && (value[0] === "'" || value[0] === '"') && value.at(-1) === value[0]) {
    return value.slice(1, -1)
  }
  return value
}

interface Token {
  readonly value: string
  readonly start: number
  readonly end: number
}

/** Split one line into shell-like tokens, preserving source offsets. */
function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < input.length) {
    while (index < input.length && /\s/.test(input[index]!)) index++
    if (index >= input.length) break
    const start = index
    let value = ''
    let quote: string | undefined
    while (index < input.length) {
      const ch = input[index]!
      if (quote !== undefined) {
        if (ch === quote) {
          quote = undefined
          index++
          continue
        }
        if (ch === '\\' && quote === '"' && index + 1 < input.length) {
          value += input[index + 1]
          index += 2
          continue
        }
        value += ch
        index++
        continue
      }
      if (ch === "'" || ch === '"') {
        quote = ch
        index++
        continue
      }
      if (/\s/.test(ch)) break
      if (ch === '\\' && index + 1 < input.length) {
        value += input[index + 1]
        index += 2
        continue
      }
      value += ch
      index++
    }
    tokens.push({ value, start, end: index })
  }
  return tokens
}
