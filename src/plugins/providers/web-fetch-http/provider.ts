/**
 * HTTP(S) implementation of the `WebFetchProvider` interface.
 * @module @agent-crawler/plugins/providers/web-fetch-http/provider
 */

import { EnvHttpProxyAgent, fetch as transportFetch, type Dispatcher } from 'undici'
import { HarnessError } from '../../../core/error/index.ts'
import { detectImageMediaType } from '../../../core/util/image.ts'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '../../../core/web/index.ts'
import { publicLookup, validatePublicTarget } from './public-address.ts'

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
  /** Restrict this provider to public targets, including redirects. */
  readonly publicOnly?: boolean
}

const MAX_IMAGE_BYTES = 1_500_000

/** Anonymous HTTP(S) fetch provider. */
export class HttpFetchProvider implements WebFetchProvider {
  readonly id = FETCH_PROVIDER_ID
  readonly supportsImages: boolean
  private readonly dispatcher: Dispatcher | undefined

  /**
   * @param options - resolved transport limits.
   */
  constructor(readonly options: HttpFetchOptions) {
    this.supportsImages = options.publicOnly === true
    this.dispatcher = this.supportsImages ? new EnvHttpProxyAgent({ connect: { lookup: publicLookup } }) : undefined
  }

  async dispose(): Promise<void> {
    await this.dispatcher?.destroy()
  }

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
      composed.throwIfAborted()
      let response: Response | Awaited<ReturnType<typeof transportFetch>>
      try {
        if (this.dispatcher !== undefined) await validatePublicTarget(current, composed)
        composed.throwIfAborted()
        const init = {
          redirect: 'manual' as const,
          signal: composed,
          headers: {
            'user-agent': this.options.userAgent,
            accept: request.image ? 'image/png,image/jpeg,image/webp,image/gif'
              : 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
          },
        }
        response = this.dispatcher === undefined ? await globalThis.fetch(current, init)
          : await transportFetch(current, { ...init, dispatcher: this.dispatcher })
      } catch (error) {
        if (signal?.aborted || error instanceof HarnessError) throw error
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
        await response.body?.cancel()
        current = parseUrl(new URL(location, current).href)
        hops++
        continue
      }

      return await this.read(response, current, request.image === true)
    }
  }

  private async read(response: Response | Awaited<ReturnType<typeof transportFetch>>, url: URL, readImage: boolean): Promise<WebFetchResult> {
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    const imageRequested = readImage && response.ok
    const { data, truncated } = await readBody(response, imageRequested
      ? Math.min(MAX_IMAGE_BYTES, this.options.maxResponseBytes) : this.options.maxResponseBytes)
    const mediaType = imageRequested ? detectImageMediaType(data) : undefined
    if (imageRequested && (truncated || mediaType === undefined
      || contentType.startsWith('image/') && contentType.split(';', 1)[0] !== mediaType)) {
      throw new HarnessError('Expected a supported image within the download size limit', 'WEB_INVALID_IMAGE')
    }
    const decoded = mediaType === undefined ? new TextDecoder().decode(data) : ''
    const text = decoded.slice(0, this.options.maxBodyChars)
    const delay = response.headers.get('retry-after')
    const retryAfterMs = delay === null ? undefined
      : /^\d{1,9}$/.test(delay) ? Number(delay) * 1000 : Math.max(0, Date.parse(delay) - Date.now())
    const updatedAt = response.headers.get('last-modified')
    const archivedAt = response.headers.get('memento-datetime')
    const kind = contentType.includes('html') ? 'html' : 'text'
    return {
      url: url.href,
      ...(updatedAt ? { updatedAt } : {}),
      ...(archivedAt ? { archivedAt } : {}),
      statusCode: response.status,
      body: { kind, content: text },
      truncated: truncated || text.length < decoded.length,
      ...(mediaType === undefined ? {} : { image: { mediaType, data: data.toString('base64') } }),
      ...(retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}),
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

/** Read a response body under a byte cap. */
async function readBody(
  response: Response | Awaited<ReturnType<typeof transportFetch>>,
  maxBytes: number,
): Promise<{ data: Buffer; truncated: boolean }> {
  if (!response.body) return { data: Buffer.alloc(0), truncated: false }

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
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining))
          bytes += remaining
        }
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

  return { data: Buffer.concat(chunks, bytes), truncated }
}
