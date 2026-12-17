import { extractPage, htmlToText } from './index.ts'
import { loginPageReason, verificationPageReason } from './verification.ts'
import type { WebFetchResult } from '../web/types.ts'

/** The usefulness of the received content, independent of HTTP success. */
export interface FetchQuality {
  readonly status: 'ok' | 'thin' | 'empty' | 'login_required' | 'verification' | 'http_error' | 'rate_limited' | 'media'
  readonly detail?: string
}

export function inspectFetch(result: WebFetchResult): FetchQuality {
  if (result.statusCode === 429) return { status: 'rate_limited', detail: 'HTTP 429' }
  if (result.statusCode < 200 || result.statusCode >= 300) {
    return { status: 'http_error', detail: `HTTP ${result.statusCode}` }
  }
  if (result.image !== undefined) return { status: 'media' }
  if (result.body.kind === 'text' && /^\s*[\[{]/.test(result.body.content)) return { status: 'ok' }

  const page = extractPage({ url: result.url, body: result.body, maxTextChars: 2_000, preserveTimeline: true })
  const verification = verificationPageReason(page.title, page.text)
  if (verification !== undefined) return { status: 'verification', detail: verification }
  // Form text can be omitted by the readable-page selector.
  const visible = result.body.kind === 'html' && page.text.length < 400
    ? htmlToText(result.body.content.replace(/<(head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' '))
    : page.text
  const login = loginPageReason(page.title, page.text) ?? loginPageReason(page.title, visible)
  if (login !== undefined) return { status: 'login_required', detail: login }
  if (page.text.length <= 12 && result.body.kind === 'html'
    && /<(?:img|picture|svg|figure)\b/i.test(result.body.content)) return { status: 'media' }
  if (!page.text && !visible && page.links.length === 0) {
    return { status: 'empty', detail: 'No readable text or links in this response' }
  }
  if (result.body.kind === 'html' && visible.length <= 12 && !/[\d:：]/.test(visible) && page.links.length === 0) {
    return { status: 'thin', detail: 'Only a short heading or page shell was available' }
  }
  return { status: 'ok' }
}
