/**
 * HTTP(S) implementation of the `WebFetchProvider` interface.
 * @module @agent-crawler/plugins/providers/web-fetch-http/provider
 */

import { HarnessError } from '../../../core/error/index.ts'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '../../../core/web/index.ts'

/** Provider id used in `ctx.web` configuration. */
export const FETCH_PROVIDER_ID = 'http'

/** Transport and size limits for the fetch provider. */
export interface HttpFetchOptions {
  /** Maximum response body size in bytes. */
  readonly maxResponseBytes: number
  /** Maximum decoded body length in characters. */
  readonly maxBodyChars: number
  /** Default timeout in milliseconds. */
  readonly timeoutMs: number
  /** Maximum redirect hops. */
  readonly maxRedirects: number
  /** `User-Agent` header sent on every request. */
  readonly userAgent: string
}

/** Anonymous HTTP(S) fetch provider. */
export class HttpFetchProvider implements WebFetchProvider {
  readonly id = FETCH_PROVIDER_ID

  /**
   * @param options - resolved transport limits.
   */
  constructor(readonly options: HttpFetchOptions) {}

  /** @returns whether the provider can fetch (always true for anonymous HTTP). */
  available(): boolean {
    return true
  }

  /**
   * Retrieve one URL.
   * @param request - the URL to fetch.
   * @param signal - cancellation forwarded to the HTTP request.
   * @returns the normalized resource.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    let current = parseUrl(request.url)

    const timeout = AbortSignal.timeout(this.options.timeoutMs)
    const composed = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    let hops = 0

    while (true) {
      let response: Response
      try {
        response = await globalThis.fetch(current, {
          redirect: 'manual',
          signal: composed,
          headers: {
            'user-agent': this.options.userAgent,
            accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
          },
        })
      } catch (error) {
        throw new HarnessError(
          `Failed to fetch ${current.href}: ${error instanceof Error ? error.message : String(error)}`,
          'WEB_FETCH_FAILED',
          { cause: error },
        )
      }

      const location = response.headers.get('location')
      if (response.status >= 300 && response.status < 400 && location !== null) {
        if (hops >= this.options.maxRedirects) {
          await response.body?.cancel()
          throw new HarnessError(
            `Exceeded ${this.options.maxRedirects} redirects while fetching ${request.url}`,
            'WEB_TOO_MANY_REDIRECTS',
          )
        }
        const next = parseUrl(new URL(location, current).href)
        await response.body?.cancel()
        current = next
        hops++
        continue
      }

      return await this.read(response, current)
    }
  }

  private async read(response: Response, url: URL): Promise<WebFetchResult> {
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    const { text, truncated } = await readBody(
      response,
      this.options.maxResponseBytes,
      this.options.maxBodyChars,
    )
    const kind = contentType.includes('html') ? 'html' : 'text'
    return {
      url: url.href,
      statusCode: response.status,
      body: { kind, content: text },
      truncated,
    }
  }
}

/** Parse and validate an absolute HTTP(S) URL. */
function parseUrl(input: string): URL {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new HarnessError(`Invalid URL: ${input}`, 'WEB_INVALID_URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HarnessError(`Unsupported URL scheme: ${url.protocol}`, 'WEB_INVALID_URL')
  }
  return url
}

/** Read a response body under byte and character caps. */
async function readBody(
  response: Response,
  maxBytes: number,
  maxChars: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: '', truncated: false }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  let truncated = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (bytes + value.byteLength > maxBytes) {
        const remaining = maxBytes - bytes
        if (remaining > 0) chunks.push(value.subarray(0, remaining))
        truncated = true
        await reader.cancel()
        break
      }
      chunks.push(value)
      bytes += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }

  let text = new TextDecoder().decode(concatBytes(chunks, bytes))
  if (text.length > maxChars) {
    text = text.slice(0, maxChars)
    truncated = true
  }
  return { text, truncated }
}

/** Concatenate byte chunks without an intermediate string copy. */
function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}
