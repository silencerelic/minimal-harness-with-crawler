import type { ImageBlock } from '../../../core/llm/index.ts'
import { htmlToText, pageImages, pageListing, unwrapPreformattedJson } from '../../../core/extract/index.ts'
import { isRecord } from '../../../core/util/guards.ts'
import { detectImageMediaType } from '../../../core/util/image.ts'
import type { WebFetchResult } from '../../../core/web/index.ts'

const MAX_ASSETS = 64
const MAX_IMAGE_BYTES = 1_500_000
const MAX_JSON_NODES = 30_000
const MEDIA_KEY = /(?:^|[_-])(?:images?|pics?|pictures?|photo|thumbnail|avatar)(?:[_-]|$)/i
const IMAGE_PATH = /\.(?:png|jpe?g|webp|gif)$/i
// Omits opaque encoding even from malformed or provider-truncated JSON.
const OPAQUE_TEXT = /[A-Za-z0-9+/_-]{256,}(?:(?:\\[rn]|[\r\n])[A-Za-z0-9+/_-]{32,})*={0,2}/g

export interface ImageReference {
  readonly location: string
  readonly caption?: string
  readonly url?: string
  readonly image?: ImageBlock
}

export interface DocumentView {
  readonly text: string
  readonly images: readonly ImageReference[]
  readonly structured: boolean
  readonly incomplete: boolean
  /** Extracted fields as received, before rendering, truncation and media annotations. */
  readonly sourceRecords?: unknown
  focus(label: string, limit: number): string
}

/** Remove opaque runs from text while keeping dates, IDs, numbers and ordinary prose. */
export function omitOpaque(text: string): string {
  return text.replace(OPAQUE_TEXT, '[encoded data omitted]')
}

function imageBlock(value: string, name: string, declared?: string): ImageBlock | undefined {
  const encoded = value.replace(/\s+/g, '')
  if (encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length > MAX_IMAGE_BYTES) return undefined
  const mediaType = detectImageMediaType(bytes)
  if (mediaType === undefined || declared !== undefined && declared.toLowerCase() !== mediaType) return undefined
  return { type: 'image', mediaType, data: bytes.toString('base64'), name }
}

function dataImage(value: string, location: string): ImageBlock | undefined {
  const prefix = /^data:(image\/(?:png|jpeg|gif|webp));base64,/i.exec(value)
  return prefix === null ? undefined : imageBlock(value.slice(prefix[0].length), location, prefix[1])
}

function imageUrl(value: string, mediaField: boolean): string | undefined {
  const url = value.length <= 2_048 && /^https?:\/\//i.test(value) ? URL.parse(value) : null
  return url !== null && !url.username && !url.password && (mediaField || IMAGE_PATH.test(url.pathname))
    ? url.href : undefined
}

/** Recover intact image URL fields from a broken document without assigning record ownership. */
function markUnparsedImages(text: string, addImage: (ref: ImageReference) => string): string {
  return text.replace(/"([\w-]{1,100})"\s*:\s*"(https?:(?:[^"\\\r\n]|\\\/){1,2048})"/gi,
    (full: string, field: string, value: string, offset: number) => {
      const url = imageUrl(value.replaceAll('\\/', '/'), MEDIA_KEY.test(field))
      return url === undefined ? full : `${full} ${addImage({ location: `Unparsed field ${field} at offset ${offset}`, url })}`
    })
}

export function prepareDocument(result: WebFetchResult, readable: string): DocumentView {
  const { url, body } = result
  const images: ImageReference[] = []
  const byLocation = new Map<string, number>()
  let incomplete = result.truncated
  const addImage = (ref: ImageReference): string => {
    const key = JSON.stringify([ref.location, ref.url])
    const previous = byLocation.get(key)
    if (previous !== undefined) return `[image ${previous}]`
    if (images.length >= MAX_ASSETS) {
      incomplete = true
      return '[image reference limit reached]'
    }
    images.push(ref)
    byLocation.set(key, images.length)
    return `[image ${images.length}]`
  }
  const json = body.kind === 'html' ? unwrapPreformattedJson(body.content)
    : /^[\s\uFEFF]*[\[{]/.test(body.content) ? body.content.trim() : undefined
  if (json !== undefined) {
    let data: unknown
    try {
      const parsed = parseDocumentJson(json)
      data = parsed.value
      incomplete ||= parsed.repaired
    } catch {
      // Do not normalize escaped text before parsing. Invalid or truncated
      // source remains inspectable in bounded, scrubbed chunks.
      const readable = omitOpaque(json).replace(/\\(?:\\|u([0-9a-f]{4}))/gi,
        (sequence: string, code: string | undefined) => code === undefined || Number.parseInt(code, 16) < 32
          ? sequence : String.fromCharCode(Number.parseInt(code, 16)))
      const text = markUnparsedImages(readable, addImage)
      return { text, images, structured: true, incomplete: true, focus: (label, limit) => focusText(text, label, limit) }
    }
    if (isRecord(data) && typeof data.nbformat === 'number' && Array.isArray(data.cells)) {
      const cells = data.cells.map((cell: unknown, index) => {
        if (!isRecord(cell)) return { cell: index }
        return {
          cell: index, type: cell.cell_type,
          source: joinSource(cell.source),
          ...(Array.isArray(cell.outputs) && cell.outputs.length
            ? { outputs: cell.outputs.map(notebookOutput) } : {}),
        }
      })
      data = { nbformat: data.nbformat, cells }
    }
    let nodes = 0
    const render = (value: unknown, path: string, key: string, depth: number, media: boolean): unknown => {
      if (++nodes > MAX_JSON_NODES || depth > 32) {
        incomplete = true
        return '[structure limit reached]'
      }
      if (typeof value === 'string') {
        const embedded = dataImage(value, path)
          ?? (/^image\/(?:png|jpeg|gif|webp)$/i.test(key) ? imageBlock(value, path, key) : undefined)
        if (embedded) return addImage({ location: path, image: embedded })
        const link = imageUrl(value, media)
        if (link !== undefined) {
          const reference = addImage({ location: path, url: link })
          return `${link} ${reference}`
        }
        if (/<(?:img|picture|figure)\b/i.test(value)) {
          const refs = pageImages(value, url, 12).flatMap((ref, index) => {
            const location = `${path} image ${index + 1}`
            const image = dataImage(ref.src, location)
            if (image === undefined && ref.src.startsWith('data:')) return []
            return [addImage({ location, ...(ref.caption ? { caption: omitOpaque(ref.caption) } : {}),
              ...(image === undefined ? { url: ref.src } : { image }) })]
          })
          if (refs.length > 0) return [omitOpaque(htmlToText(value)), ...refs].join(' ').trim()
        }
        return omitOpaque(value)
      }
      if (Array.isArray(value)) {
        const items: unknown[] = []
        for (const item of value as readonly unknown[]) {
          if (nodes >= MAX_JSON_NODES) { incomplete = true; break }
          items.push(render(item, `${path}[${items.length}]`, key, depth + 1, media))
        }
        return items
      }
      if (isRecord(value)) {
        const fields: [string, unknown][] = []
        for (const [name, item] of Object.entries(value)) {
          if (nodes >= MAX_JSON_NODES) { incomplete = true; break }
          // Media keys describe their own value or nested resource object.
          const imageKey = MEDIA_KEY.test(name)
          fields.push([omitOpaque(name), render(
            /^image\//i.test(name) && Array.isArray(item) ? joinSource(item) : item,
            `${path}[${JSON.stringify(omitOpaque(name.slice(0, 120)))}]`, name, depth + 1, imageKey || media,
          )])
        }
        return Object.fromEntries(fields)
      }
      return value
    }
    const rendered = render(data, '$', '', 0, false)
    const text = JSON.stringify(rendered, null, 2)
    return { text, images, structured: true, incomplete, sourceRecords: data,
      focus: (label, limit) => focusRecords(rendered, label, limit) }
  }
  const text = omitOpaque(readable)
  const refs = body.kind === 'html' ? pageImages(body.content, url, MAX_ASSETS + 1) : []
  for (const ref of refs) {
    const image = dataImage(ref.src, 'HTML image')
    if (image === undefined && ref.src.startsWith('data:')) continue
    addImage({
      location: image === undefined ? 'HTML image' : `HTML image ${images.length + 1}`,
      ...(ref.caption === undefined ? {} : { caption: omitOpaque(ref.caption) }),
      ...(image === undefined ? { url: ref.src } : { image }),
    })
  }
  return { text, images, structured: false, incomplete, focus: (label, limit) => focusText(text, label, limit) }
}

/** Some HTML renderers emit raw line breaks inside a quoted JSON string. */
function parseDocumentJson(json: string): { value: unknown; repaired: boolean } {
  try {
    return { value: JSON.parse(json), repaired: false }
  } catch (error) {
    const repaired = json.replace(/"(?:[^"\\]|\\.)*"/gs, literal =>
      literal.replace(/[\u0000-\u001f]/g, ch => JSON.stringify(ch).slice(1, -1)))
    if (repaired === json) throw error
    return { value: JSON.parse(repaired), repaired: true }
  }
}

function focusText(text: string, label: string, limit: number): string {
  const match = text.indexOf(label)
  if (match < 0) return '[No exact match in the received text.]'
  const from = Math.max(0, match - Math.floor(limit / 4))
  return `[Text near offset ${match}]\n${text.slice(from, from + limit)}`
}

/** Return the smallest record containing the matched field, with its exact path. */
function focusRecords(value: unknown, label: string, limit: number): string {
  const matches: { path: string; record: unknown }[] = []
  const visit = (item: unknown, path: string): void => {
    if (matches.length >= 5) return
    if (Array.isArray(item)) {
      for (const [index, entry] of item.entries()) {
        visit(entry, `${path}/${index}`)
        if (matches.length >= 5) break
      }
    } else if (isRecord(item)) {
      if (Object.values(item).some(field => (typeof field === 'string' || typeof field === 'number')
        && (String(field).includes(label) || typeof field === 'string' && field.includes('<')
          && htmlToText(field).includes(label)))) matches.push({ path, record: item })
      for (const [name, field] of Object.entries(item)) {
        visit(field, `${path}/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`)
        if (matches.length >= 5) break
      }
    }
  }
  visit(value, '')
  if (!matches.length) return focusText(JSON.stringify(value, null, 2), label, limit)
  const records = matches.map(({ path, record }) => `${path || '(document root)'}\n${JSON.stringify(record, null, 2)}`).join('\n\n')
  if (records.length <= limit) return records
  return `${records.slice(0, limit)}\n[Matching records truncated. Use document offsets to inspect more.]`
}

function joinSource(value: unknown): unknown {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')
    ? value.join('') : value
}

function notebookOutput(value: unknown): unknown {
  if (!isRecord(value)) return value
  return {
    type: value.output_type,
    ...(value.name === undefined ? {} : { name: value.name }),
    ...(value.text === undefined ? {} : { text: joinSource(value.text) }),
    ...(value.data === undefined ? {} : { data: value.data }),
    ...(value.ename === undefined ? {} : { error: value.ename, detail: value.evalue }),
  }
}

export function renderListing(result: WebFetchResult, limit: number): string[] {
  if (result.body.kind !== 'html') return []
  const { rows, nextPages, more } = pageListing(result.body.content, result.url, limit)
  if (rows.length === 0 && nextPages.length === 0) return []
  return [
    '[List observations from this page (/rows for inspect). Date labels retain the source meaning. Full coverage and ordering are unverified.]',
    ...rows.map(row => JSON.stringify({ ...row, title: omitOpaque(row.title) })),
    ...nextPages.map(url => `Next page: ${url}`),
    ...(more ? ['[More dated rows are present in this response.]'] : []),
  ]
}
