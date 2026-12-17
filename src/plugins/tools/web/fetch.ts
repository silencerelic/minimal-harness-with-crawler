/**
 * Model-facing `web_fetch` tool registration.
 * @module @agent-crawler/plugins/tools/web/fetch
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '../../../core/error/index.ts'
import { extractPage, htmlToText, pageListing } from '../../../core/extract/index.ts'
import { inspectFetch, type FetchQuality } from '../../../core/extract/quality.ts'
import type { SessionId } from '../../../core/session/index.ts'
import { defineTool, ToolImageResult, type ToolRunContext } from '../../../core/tools/index.ts'
import type {} from '../../../core/system-prompt/index.ts'
import type {} from '../../../core/tools/index.ts'
import type { WebFetchResult } from '../../../core/web/index.ts'
import { cutoffDays } from './cutoff.ts'
import { createReviews, type CountReading } from './decision.ts'
import { countEvidence } from './evidence.ts'
import { omitOpaque, prepareDocument, renderListing, type DocumentView } from './document.ts'
import { requestKey, researchNote, type ResearchFor } from './research.ts'
import { inspectRecords, inspectSchema } from './inspect.ts'

/** Default cap on one `web_fetch` output, in characters. */
export const DEFAULT_FETCH_MAX_OUTPUT_CHARS = 200_000

/** Prompt order slot for web fetch guidance. */
const FETCH_SECTION_ORDER = 120

/** Track failures only for the current turn. Never suppress a request. */
function failureHints(ctx: Context, threshold: number) {
  if (!Number.isSafeInteger(threshold) || threshold < 0) {
    throw new HarnessError('fetchFailureHintAfter must be a nonnegative integer', 'TOOL_WEB_INVALID_CONFIG')
  }
  const turns = new Map<SessionId, Map<string, number>>()
  if (threshold > 0) {
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end') turns.delete(session)
    })
  }
  return (session: SessionId, url: string, failed: boolean): string => {
    if (!threshold) return ''
    const host = URL.parse(url)?.hostname
    if (!host) return ''
    if (!failed) {
      turns.get(session)?.delete(host)
      return ''
    }
    const counts = turns.get(session) ?? new Map<string, number>()
    turns.set(session, counts)
    const count = (counts.get(host) ?? 0) + 1
    counts.set(host, count)
    if (count < threshold) return ''
    return `\n[Repeated fetch failures for ${host}. Switch to an independent source. For historical totals, look for dated activity around the cutoff.]`
  }
}

/**
 * Register `web_fetch` and its prompt guidance.
 * @param ctx - plugin context; registrations are scoped to its fiber.
 * @param maxOutputChars - configured output cap.
 * @param extractHtml - render readable text from HTML.
 * @param hintAfter - consecutive failures before a source-change hint, zero disables.
 * @param review - shared turn-local count review.
 * @param previewChars - default model-visible page body budget, zero disables previews.
 */
export function applyWebFetchTool(
  ctx: Context, maxOutputChars: number, extractHtml = false, hintAfter = 0,
  review = createReviews(ctx),
  previewChars = 0,
  research: ResearchFor = () => undefined,
  chunkChars = 0,
): void {
  if (!Number.isInteger(maxOutputChars) || maxOutputChars < 1) {
    throw new HarnessError('fetchMaxChars must be a positive integer', 'TOOL_WEB_INVALID_CONFIG')
  }
  if (!Number.isSafeInteger(previewChars) || previewChars < 0 || previewChars > maxOutputChars) {
    throw new HarnessError('fetchPreviewChars must be between zero and fetchMaxChars', 'TOOL_WEB_INVALID_CONFIG')
  }
  if (!Number.isSafeInteger(chunkChars) || chunkChars < 0 || chunkChars > maxOutputChars) {
    throw new HarnessError('fetchChunkChars must be between zero and fetchMaxChars', 'TOOL_WEB_INVALID_CONFIG')
  }

  const hint = failureHints(ctx, hintAfter)
  async function readImage(
    source: string, label: string, exec: ToolRunContext, turn: ReturnType<ResearchFor>,
  ): Promise<string | ToolImageResult> {
    const key = requestKey(source)
    if (turn !== undefined && !turn.admitImage(key)) {
      return `${label}\n[Image already requested, unavailable, or current turn image limit reached.]`
    }
    const started = performance.now()
    let media: WebFetchResult
    try {
      media = await ctx.web.fetch({ url: source, image: true }, exec.signal)
    } catch (error) {
      turn?.releaseImage(key, false)
      throw error
    }
    const clock = turn === undefined ? ''
      : researchNote(Math.round(performance.now() - started), false, exec.researchDeadline)
    if (media.image === undefined) {
      turn?.releaseImage(key, [401, 403, 404, 410].includes(media.statusCode))
      return `${label}\n[Image read returned HTTP ${media.statusCode}.]${clock}`
    }
    return new ToolImageResult(`${label}\nImage received from ${media.url}${clock}`,
      [{ type: 'image', ...media.image, name: 'Source image' }])
  }

  const tool = defineTool({
    name: 'web_fetch',
    description:
      (extractHtml
        ? 'Fetch one absolute http(s) URL and return readable page text. '
        : 'Fetch one absolute http(s) URL and return its decoded text body. ')
      + 'Use it to read a page found by web_search; non-2xx responses are returned with their status.'
      + (previewChars ? ' Returns a preview by default. Use view "full" when more context is needed.' : '')
      + (chunkChars ? ' Use offset to continue a document, focus for matching records, image to read a listed image,'
        + ' view "image" to read a known image URL, or inspect to compare fields or dates in the received records.' : ''),
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Absolute http(s) URL to retrieve.',
        },
        view: {
          type: 'string', enum: chunkChars ? ['preview', 'full', 'image'] : ['preview', 'full'],
          description: chunkChars ? 'Read a preview, a larger excerpt, or the image at a public URL.'
            : 'Read the preview or expand to the full tool body, subject to the provider and tool limits.',
        },
        ...(chunkChars ? {
          offset: { type: 'integer', description: 'Start position for the next chunk, as reported by this tool.' },
          focus: { type: 'string', description: 'Exact text to locate in JSON records such as a title, identifier, or label.' },
          image: { type: 'integer', description: 'Read one listed image by its 1-based number for this page URL.' },
          refresh: { type: 'boolean', description: 'Fetch a fresh observation of this URL.' },
          inspect: inspectSchema,
        } : {}),
      },
      required: ['url'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const url = args.url
      if (typeof url !== 'string' || url.trim().length === 0) {
        throw new HarnessError('web_fetch requires a non-empty url', 'TOOL_INVALID_ARGS')
      }
      const offset = args.offset === undefined ? 0 : args.offset
      const imageIndex = args.image
      const focus = typeof args.focus === 'string' ? args.focus.trim() : undefined
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
        || imageIndex !== undefined && (typeof imageIndex !== 'number' || !Number.isSafeInteger(imageIndex) || imageIndex < 1)
        || focus !== undefined && (!focus || focus.length > 200)
        || focus !== undefined && (offset > 0 || imageIndex !== undefined)
        || imageIndex !== undefined && (offset > 0 || args.refresh === true)
        || args.view === 'image' && (offset > 0 || imageIndex !== undefined || focus !== undefined
          || args.inspect !== undefined || args.refresh === true)
        || args.inspect !== undefined && (offset > 0 || imageIndex !== undefined || focus !== undefined)) {
        throw new HarnessError('Use one document position, focus, image or inspection', 'TOOL_INVALID_ARGS')
      }
      const turn = research(exec.agent.sessionId)
      if (args.view === 'image') {
        return readImage(url, `Image source: ${url}`, exec, turn)
      }
      const key = JSON.stringify([ctx.web.fetchSelection(), requestKey(url)])
      const request = { url, ...(exec.researchDeadline === undefined ? {} : { researchDeadline: exec.researchDeadline }) }
      const load = () => ctx.web.fetch(request, exec.signal)
      let observation
      try {
        if (turn === undefined) {
          const started = performance.now()
          const value = await load()
          observation = { value, fetchedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - started), reused: false }
        } else {
          observation = await turn.pages.get(key, load,
            value => ![408, 429].includes(value.statusCode) && value.statusCode < 500
              && !value.backends?.some(backend => backend.errorCode === 'WEB_FETCH_INSUFFICIENT_TIME'),
            args.refresh === true)
        }
      } catch (error) {
        if (exec.signal.aborted || !(error instanceof HarnessError)) throw error
        const note = hint(exec.agent.sessionId, url, true)
        if (!note) throw error
        throw new HarnessError(error.message + note, error.code, { cause: error })
      }
      const { value: result, fetchedAt } = observation
      const quality = inspectFetch(result)
      const clock = turn === undefined ? '' : researchNote(observation.durationMs, observation.reused, exec.researchDeadline)
      const usable = quality.status === 'ok' || quality.status === 'media'
      const failed = hint(exec.agent.sessionId, url, !usable)
      const view = [key, fetchedAt, args.view === 'full' ? 'full' : 'preview', String(offset), focus ?? '']
      if (turn !== undefined && imageIndex === undefined && args.inspect === undefined) {
        const previous = turn.seenView(view, exec.toolCallId)
        if (observation.reused && previous !== undefined && previous !== exec.toolCallId) {
          return `${result.url} (HTTP ${result.statusCode})\n[Same observation and view as fetch call ${previous}.]${clock}${failed}`
        }
      }
      const days = cutoffDays(exec.question)
      const renderedPage = (extractHtml || days || chunkChars) && result.body.kind === 'html'
        ? extractPage({ url: result.url, body: result.body, maxTextChars: chunkChars
          ? Math.max(maxOutputChars, result.body.content.length) : maxOutputChars,
          preserveTableRows: true, preserveTimeline: true })
        : undefined
      const document = chunkChars && usable
        ? prepareDocument(result, extractHtml && renderedPage ? renderedPage.text : result.body.content)
        : undefined
      if (args.inspect !== undefined) {
        const listing = document !== undefined && result.body.kind === 'html' && !document.structured
          ? pageListing(result.body.content, result.url, 1_000) : undefined
        const records = document?.sourceRecords ?? listing
        if (records === undefined) return `${result.url}\n[No structured records available for inspection.]${clock}${failed}`
        const inspection = inspectRecords(records, args.inspect, document?.incomplete === true || listing?.more === true)
        return `${result.url} (HTTP ${result.statusCode})\nRetrieved (observation time only): ${fetchedAt}`
          + `\n${JSON.stringify(inspection, null, 2)}${clock}`
      }
      if (imageIndex !== undefined) {
        const asset = document?.images[imageIndex - 1]
        if (asset === undefined) return `${result.url}\n[Image ${imageIndex} is unavailable in this response.]${clock}`
        const label = `Image ${imageIndex} from ${result.url}\nLocation: ${asset.location}`
          + (asset.url === undefined ? '' : `\nSource: ${asset.url}`)
          + (asset.caption === undefined ? '' : `\nCaption: ${asset.caption}`)
        if (asset.image !== undefined) {
          if (turn !== undefined && !turn.admitImage(JSON.stringify([fetchedAt, result.url, imageIndex]))) {
            return `${label}\n[Image already requested or current turn image limit reached.]${clock}`
          }
          return new ToolImageResult(label + clock, [asset.image])
        }
        if (asset.url === undefined) return `${label}\n[Image bytes unavailable.]${clock}`
        return readImage(asset.url, label, exec, turn)
      }
      const readings: CountReading[] = []
      const provider = days ? result.fetchedBy ?? ctx.web.fetchSelection().ids[0] : undefined
      return renderFetch(result, maxOutputChars, extractHtml, days, readings, provider,
        args.view === 'full' || offset > 0 ? 0 : previewChars, fetchedAt, quality,
        renderedPage, document, offset, chunkChars, focus)
        + review(exec.agent.sessionId, days, readings)
        + clock + failed
    },
  })

  ctx.effect(() => ctx.tools.register(tool))
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool-web/web-fetch',
    order: FETCH_SECTION_ORDER,
    text: 'Use web_fetch to verify a search excerpt, inspect its context or read a source directly.',
  }))
}

/** Render one fetch outcome for the model, honoring the output cap. */
function renderFetch(
  result: WebFetchResult, maxOutputChars: number, extractHtml: boolean,
  days: readonly string[] | undefined, readings: CountReading[], provider: string | undefined, previewChars: number,
  fetchedAt: string, quality: FetchQuality, page: ReturnType<typeof extractPage> | undefined,
  document: DocumentView | undefined, offset: number, chunkChars: number, focus: string | undefined,
): string {
  const sourceText = extractHtml && page ? page.text : result.body.content
  const text = document?.text ?? (chunkChars ? omitOpaque(sourceText) : sourceText)
  let body = text.slice(0, maxOutputChars)
  const metadata = [`Retrieved (observation time only): ${fetchedAt}`]
  if (page !== undefined) metadata.push(`Title: ${page.title}`)
  if (page?.updatedAt !== undefined) metadata.push(`Updated: ${page.updatedAt}`)
  if (result.updatedAt && result.updatedAt !== page?.updatedAt) metadata.push(`Provider modified: ${result.updatedAt}`)
  if (result.archivedAt) metadata.push(`Archive capture: ${result.archivedAt}`)
  if (page?.publishedAt !== undefined) metadata.push(`Published: ${page.publishedAt}`)
  if (result.publishedAt !== undefined && result.publishedAt !== page?.publishedAt) {
    metadata.push(`Provider publication metadata: ${result.publishedAt}`)
  }

  const notes: string[] = []
  if (quality.status !== 'ok' && quality.status !== 'media') {
    notes.push(`[Content status: ${quality.status}. ${quality.detail ?? ''}]`)
  }
  if (result.retryAfterMs !== undefined) notes.push(`[Source Retry-After: ${result.retryAfterMs} ms.]`)
  let evidence = ''
  const positions: number[] = []
  if (days && quality.status === 'ok') {
    // A profile's aggregate can live in a navigation header outside the main article.
    const visible = result.body.kind === 'html'
      ? htmlToText(result.body.content.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, ' '))
      : result.body.content
    evidence = (chunkChars ? omitOpaque(visible) : visible).slice(0, maxOutputChars)
    notes.push(...countEvidence(days, {
      sourceType: 'page', url: result.url, fetchedAt, provider,
      publishedAt: page?.publishedAt ?? result.publishedAt, title: page?.title,
      updatedAt: page?.updatedAt ?? result.updatedAt, archivedAt: result.archivedAt,
      status: result.statusCode, text: evidence,
      truncated: result.truncated || evidence.length < visible.length,
    }, readings, positions))
  }
  if (chunkChars && document === undefined) {
    const limit = Math.min(chunkChars, previewChars || chunkChars)
    if (body.length > limit) notes.push(`[Unavailable source body clipped to ${limit} characters.]`)
    body = body.slice(0, limit)
  } else if (document !== undefined && focus !== undefined) {
    body = document.focus(focus, chunkChars)
  } else if (document !== undefined && (document.structured || offset > 0 || !previewChars)) {
    const limit = Math.min(chunkChars, previewChars || chunkChars)
    const end = Math.min(text.length, offset + limit)
    body = text.slice(offset, end)
    if (offset >= text.length && offset > 0) notes.push('[Offset is beyond the available document.]')
    if (end < text.length) notes.push(`[Document excerpt. Use offset ${end} to continue${previewChars ? ', or view "full" for a larger first chunk' : ''}.]`)
  } else if (previewChars && body.length > previewChars) {
    body = preview(body, evidence, positions, previewChars)
    notes.push(chunkChars
      ? '[Page preview. Use view "full" to start reading document chunks.]'
      : '[Page preview. Call web_fetch with view "full" to read more of this URL.]')
  }
  if (result.truncated) notes.push('[body truncated by the fetch provider]')
  if (page?.textTruncated || document === undefined && text.length > maxOutputChars) {
    notes.push(`[output truncated to ${maxOutputChars} characters]`)
  }
  if (document?.incomplete) notes.push('[Document structure may be incomplete.]')
  if (document !== undefined) {
    if (!document.structured && offset === 0 && focus === undefined) notes.push(...renderListing(result, 16))
    if (document.images.length > 0 && (document.structured || offset === 0 && focus === undefined)) {
      notes.push('[Images associated with this document. Use the image number with this URL.]')
      const indexes = document.structured
        ? [...new Set([...body.matchAll(/\[image (\d+)\]/g)].map(match => Number(match[1])))]
        : document.images.slice(0, 16).map((_, index) => index + 1)
      for (const index of indexes.slice(0, 16)) {
        const image = document.images[index - 1]
        if (image === undefined) continue
        notes.push(`Image ${index} | ${image.location.slice(0, 220)}${image.caption ? ` | ${image.caption}` : ''}`)
      }
      if (indexes.length === 0 && document.structured) {
        notes.push(`[${document.images.length} image references in the document. Read more or use focus to locate the relevant record.]`)
      } else if (indexes.length < document.images.length) {
        notes.push(`[${document.images.length} image references in the document.]`)
      }
    }
  }
  const failed = result.backends?.filter((backend) => !backend.ok) ?? []
  if (failed.length > 0) {
    const attempts = failed
      .map((backend) => `${backend.id} ${backend.errorCode ?? 'failed'}`)
      .join(', ')
    notes.push(`[fetch fallback: ${attempts}; served by ${result.fetchedBy ?? 'unknown'}]`)
  }

  return [`${result.url} (HTTP ${result.statusCode})`, ...metadata, '', body, ...notes].join('\n')
}

/** Include the page opening and distinct windows around count matches. */
function preview(body: string, evidence: string, positions: readonly number[], limit: number): string {
  if (!positions.length || limit < 400) return body.slice(0, limit)
  const separator = '\n\n[…]\n\n'
  const prefix = body.slice(0, Math.floor(limit / 3))
  const size = Math.min(800, Math.floor((limit - prefix.length) / positions.length) - separator.length)
  const excerpts = [prefix]
  const windows: { start: number; end: number }[] = []
  for (const position of positions) {
    if (windows.some(window => position >= window.start && position < window.end - Math.floor(size / 4))) continue
    const start = Math.max(0, position - Math.floor(size / 3))
    const end = start + size
    const excerpt = evidence.slice(start, end)
    if (excerpt && !prefix.includes(excerpt)) {
      windows.push({ start, end })
      excerpts.push(excerpt)
    }
  }
  return excerpts.length === 1 ? body.slice(0, limit) : excerpts.join(separator)
}
