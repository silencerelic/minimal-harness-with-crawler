/**
 * Rule-based page extraction for the crawl pipeline. It turns a fetched HTML
 * or text body into title, text, links, and basic metadata without a model.
 * @module @agent-crawler/extract
 */

/** One extracted page, ready to become a JSONL document record. */
export interface ExtractedPage {
  /** Best available title; never empty. */
  readonly title: string
  /** Readable body text, already whitespace-normalized and capped. */
  readonly text: string
  /** Absolute HTTP(S) links found in the page, deduplicated. */
  readonly links: readonly string[]
  /** True when the configured text cap cut the body. */
  readonly textTruncated: boolean
  /** Open Graph site name, when present. */
  readonly siteName?: string
  /** Author metadata, when present. */
  readonly author?: string
  /** Publication timestamp from metadata, when present. */
  readonly publishedAt?: string
  /** Meta description, when present. */
  readonly description?: string
  /** Canonical page URL from the document, when present. */
  readonly canonicalUrl?: string
}

/** Input for {@link extractPage}. */
export interface ExtractInput {
  /** URL the body was fetched from; used to resolve relative links. */
  readonly url: string
  /** Body classified by the fetch provider. */
  readonly body:
    | { readonly kind: 'html'; readonly content: string }
    | { readonly kind: 'text'; readonly content: string }
  /** Maximum characters retained in `text`. Defaults to 20,000. */
  readonly maxTextChars?: number
}

const DEFAULT_MAX_TEXT_CHARS = 20_000
const TITLE_MAX_CHARS = 300

/** Elements that separate text into lines when flattened. */
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'dd', 'details', 'dialog',
  'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'menu', 'nav', 'ol', 'option', 'p', 'pre',
  'section', 'select', 'summary', 'table', 'tbody', 'td', 'textarea', 'tfoot', 'th', 'thead',
  'tr', 'ul',
])

/** Elements that never contain content or a matching closing tag. */
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param',
  'source', 'track', 'wbr',
])

/** Non-content elements stripped before text selection. */
const BOILERPLATE_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'canvas', 'object', 'embed',
])

/** Structural elements that are almost always site chrome. */
const NOISE_TAGS = new Set(['nav', 'aside', 'footer', 'header', 'form', 'dialog', 'button', 'select'])

/** Container elements whose class/id/role may mark site chrome or widgets. */
const NOISE_CONTAINER_TAGS = new Set(['div', 'section', 'ul', 'ol', 'dl', 'table', 'figure'])

/** ARIA roles that never contain article prose. */
const NOISE_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'search', 'menu', 'toolbar'])

/** Link-text share above which a container is treated as navigation. */
const LINK_TEXT_DENSITY = 0.6

/** Class/id fragments that usually mark the article body. */
const CONTENT_MARKERS =
  /(?:^|[\s_-])(article|body|content|entry|main|paragraph|post|prose|story|text)(?:$|[\s_-])/i

/** Container tags considered when no `<article>` or `<main>` exists. */
const CONTENT_CONTAINER_TAGS = new Set(['div', 'section', 'td'])

/** A marked container must hold at least this share of the body text. */
const CONTENT_TEXT_SHARE = 0.6

/** Short marked containers are treated as widgets, not the article body. */
const MIN_CONTENT_TEXT_CHARS = 200

/** Class/id fragments that usually mark chrome, widgets, or boilerplate. */
const NOISE_MARKERS =
  /(?:^|[\s_-])(nav|navbar|menu|sidebar|footer|header|breadcrumb|share|social|cookie|consent|subscribe|newsletter|advert\w*|ads?|promo\w*|related|recommend\w*|comment\w*|toolbar|masthead|pagination|pager)(?:$|[\s_-])/i

/** Matches one start or end tag while tolerating `>` inside quoted attributes. */
const TAG_PATTERN = /<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g

/** Matches every block-level tag so flattening can insert line breaks. */
const BLOCK_TAG_PATTERN = new RegExp(
  `</?(?:${[...BLOCK_TAGS].join('|')})\\b[^>]*>`,
  'gi',
)

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'yclid',
  'mc_cid',
  'mc_eid',
  'igshid',
])

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  // Markup-significant and punctuation.
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  quot: '"',
  lsquo: '‘',
  rsquo: '’',
  sbquo: '‚',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
  laquo: '«',
  raquo: '»',
  lsaquo: '‹',
  rsaquo: '›',
  ndash: '–',
  mdash: '—',
  horbar: '―',
  hellip: '…',
  bull: '•',
  middot: '·',
  prime: '′',
  dagger: '†',
  Dagger: '‡',
  permil: '‰',
  sect: '§',
  para: '¶',
  copy: '©',
  reg: '®',
  trade: '™',
  // Whitespace and invisible controls.
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  hairsp: ' ',
  zwnj: '',
  zwj: '',
  lrm: '',
  rlm: '',
  // Currency.
  cent: '¢',
  pound: '£',
  yen: '¥',
  euro: '€',
  curren: '¤',
  // Math and logic.
  plusmn: '±',
  times: '×',
  divide: '÷',
  minus: '−',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  sup1: '¹',
  sup2: '²',
  sup3: '³',
  deg: '°',
  micro: 'µ',
  le: '≤',
  ge: '≥',
  ne: '≠',
  equiv: '≡',
  asymp: '≈',
  infin: '∞',
  sum: '∑',
  prod: '∏',
  radic: '√',
  int: '∫',
  part: '∂',
  nabla: '∇',
  isin: '∈',
  notin: '∉',
  cap: '∩',
  cup: '∪',
  and: '∧',
  or: '∨',
  not: '¬',
  forall: '∀',
  exist: '∃',
  empty: '∅',
  // Arrows.
  larr: '←',
  uarr: '↑',
  rarr: '→',
  darr: '↓',
  harr: '↔',
  crarr: '↵',
  // Greek.
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  omicron: 'ο',
  pi: 'π',
  rho: 'ρ',
  sigma: 'σ',
  sigmaf: 'ς',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  // Western European accents.
  aacute: 'á',
  agrave: 'à',
  acirc: 'â',
  atilde: 'ã',
  auml: 'ä',
  aring: 'å',
  aelig: 'æ',
  ccedil: 'ç',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  euml: 'ë',
  iacute: 'í',
  igrave: 'ì',
  icirc: 'î',
  iuml: 'ï',
  ntilde: 'ñ',
  oacute: 'ó',
  ograve: 'ò',
  ocirc: 'ô',
  otilde: 'õ',
  ouml: 'ö',
  oslash: 'ø',
  uacute: 'ú',
  ugrave: 'ù',
  ucirc: 'û',
  uuml: 'ü',
  yacute: 'ý',
  yuml: 'ÿ',
  szlig: 'ß',
}

/**
 * Extract one page. Non-HTML text is kept as-is apart from normalization.
 * @param input - fetched URL, body, and optional text cap.
 * @returns normalized fields for the document record.
 */
export function extractPage(input: ExtractInput): ExtractedPage {
  const maxTextChars = input.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS
  if (input.body.kind === 'text') {
    const normalized = normalizeText(input.body.content)
    const text = truncate(normalized, maxTextChars)
    const firstLine = text.split('\n').find((line) => line.length > 0)
    return {
      title: truncate(firstLine ?? input.url, TITLE_MAX_CHARS),
      text,
      links: [],
      textTruncated: text.length < normalized.length,
    }
  }

  return extractHtml(input.body.content, input.url, maxTextChars)
}

/**
 * Canonicalize an HTTP(S) URL for deduplication. Fragments and common
 * tracking parameters are removed and query parameters are sorted.
 * @param raw - absolute URL or a reference relative to `base`.
 * @param base - optional base URL.
 * @returns the canonical URL, or undefined when it is not HTTP(S).
 */
export function canonicalizeUrl(raw: string, base?: string): string | undefined {
  let url: URL
  try {
    url = base === undefined ? new URL(raw) : new URL(raw, base)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) {
    const normalized = key.toLowerCase()
    if (normalized.startsWith('utm_') || TRACKING_PARAMS.has(normalized)) {
      url.searchParams.delete(key)
    }
  }
  url.searchParams.sort()
  return url.href
}

/**
 * Extract absolute HTTP(S) links from an HTML document.
 * @param html - raw HTML.
 * @param baseUrl - URL used to resolve relative references.
 * @returns deduplicated canonical links in document order.
 */
export function extractLinks(html: string, baseUrl: string): readonly string[] {
  const links: string[] = []
  const seen = new Set<string>()
  for (const match of html.matchAll(/<a\b[^>]*>/gi)) {
    const href = readAttributes(match[0]).href
    if (href === undefined) continue
    const target = href.trim()
    if (target.length === 0 || target.startsWith('#')) continue
    const canonical = canonicalizeUrl(target, baseUrl)
    if (canonical === undefined || seen.has(canonical)) continue
    seen.add(canonical)
    links.push(canonical)
  }
  return links
}

/**
 * Convert HTML to readable text using block-level line breaks and entity
 * decoding. Inline tags vanish without inserting spaces so code and words are
 * not split; script and style bodies are discarded.
 * @param html - raw HTML.
 * @returns normalized text.
 */
export function htmlToText(html: string): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|iframe|canvas|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(BLOCK_TAG_PATTERN, '\n')
    .replace(/<[^>]+>/g, '')
  return normalizeText(decodeEntities(cleaned))
}

function extractHtml(html: string, url: string, maxTextChars: number): ExtractedPage {
  const meta = readMeta(html)
  const content = selectContent(html)
  const rawTitle = meta.title ?? readTitleTag(html) ?? readFirstHeading(html) ?? ''
  const title = truncate(
    collapseWhitespace(decodeEntities(rawTitle)) || hostnameOf(url),
    TITLE_MAX_CHARS,
  )
  const normalized = htmlToText(content)
  const text = truncate(normalized, maxTextChars)
  const contentLinks = extractLinks(content, url)
  const page: ExtractedPage = {
    title,
    text,
    links: contentLinks.length > 0 ? contentLinks : extractLinks(html, url),
    textTruncated: text.length < normalized.length,
  }

  const siteName = decodeEntities(meta.siteName ?? readMetaContent(html, 'property', 'og:site_name') ?? '')
  if (siteName.trim().length > 0) {
    Object.assign(page, { siteName: collapseWhitespace(siteName) })
  }
  const author = decodeEntities(meta.author ?? readMetaContent(html, 'name', 'author') ?? '')
  if (author.trim().length > 0) {
    Object.assign(page, { author: collapseWhitespace(author) })
  }
  const publishedAt = decodeEntities(meta.publishedAt
    ?? readMetaContent(html, 'property', 'article:published_time')
    ?? readMetaContent(html, 'name', 'date')
    ?? '')
  if (publishedAt.trim().length > 0) {
    Object.assign(page, { publishedAt: publishedAt.trim() })
  }
  const description = decodeEntities(meta.description
    ?? readMetaContent(html, 'property', 'og:description')
    ?? readMetaContent(html, 'name', 'description')
    ?? '')
  if (description.trim().length > 0) {
    Object.assign(page, { description: collapseWhitespace(description) })
  }
  const canonicalUrl = readCanonicalUrl(html, url)
  if (canonicalUrl !== undefined) {
    Object.assign(page, { canonicalUrl })
  }
  return page
}

/** One start or end tag with its source offsets. */
interface TagToken {
  readonly closing: boolean
  readonly name: string
  readonly attrs: string
  readonly full: string
  readonly index: number
}

/**
 * Choose the region that most likely holds the article body: the largest
 * `<article>`, else `<main>`, else the largest class/id-marked content
 * container, else the whole document; then drop site chrome. Falls back to
 * the unpruned region when pruning would remove a long page.
 */
function selectContent(html: string): string {
  const body = stripBoilerplate(html)
  const article = largestElementInner(body, 'article')
  const main = article === undefined ? largestElementInner(body, 'main') : undefined
  const region = article?.inner ?? main?.inner ?? largestContentRegion(body) ?? body
  const cleaned = removeNoise(region)
  if (textLength(cleaned) < 200 && textLength(region) > 600) return region
  return cleaned
}

/**
 * Find the largest div/section/td whose class or id marks it as content,
 * accepting it only when it holds most of the body text. This catches sites
 * whose article body is marked (for example `post-content`) but wrapped in
 * unclosed navigation markup that chrome pruning must leave intact.
 */
function largestContentRegion(html: string): string | undefined {
  const bodyTextLength = textLength(html)
  if (bodyTextLength === 0) return undefined

  const tokens = tokenizeTags(html)
  let best: { readonly inner: string; readonly length: number } | undefined
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.closing || !CONTENT_CONTAINER_TAGS.has(token.name) || isSelfClosing(token.attrs)) continue
    if (!isContentContainer(token.attrs)) continue
    const closeIndex = findMatchingClose(tokens, index)
    if (closeIndex === undefined) continue

    const inner = html.slice(token.index + token.full.length, tokens[closeIndex]!.index)
    const length = textLength(inner)
    if (length < MIN_CONTENT_TEXT_CHARS) continue
    if (length < bodyTextLength * CONTENT_TEXT_SHARE) continue
    if (best === undefined || length > best.length) best = { inner, length }
  }

  return best?.inner
}

/** @returns whether class/id marks a container as content rather than chrome. */
function isContentContainer(attrs: string): boolean {
  const parsed = readAttributes(`<x ${attrs}>`)
  const marker = `${parsed.class ?? ''} ${parsed.id ?? ''}`
  if (NOISE_MARKERS.test(marker)) return false
  return CONTENT_MARKERS.test(marker)
}

/** Remove comments, `<head>`, and non-content embedded elements. */
function stripBoilerplate(html: string): string {
  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, ' ')
  for (const tag of BOILERPLATE_TAGS) {
    cleaned = removeElements(cleaned, new Set([tag]))
  }
  return cleaned
}

/** Remove site chrome and widget containers from one selected region. */
function removeNoise(html: string): string {
  const withoutChrome = removeElements(html, NOISE_TAGS)
  return removeElements(withoutChrome, NOISE_CONTAINER_TAGS, isNoiseContainer)
}

/**
 * @returns whether class/id/role marks a container as non-content, or the
 * container is link-dominated enough to be navigation rather than prose.
 */
function isNoiseContainer(attrs: string, inner: string): boolean {
  const parsed = readAttributes(`<x ${attrs}>`)
  const role = parsed.role?.toLowerCase()
  if (role !== undefined && NOISE_ROLES.has(role)) return true
  const marker = `${parsed.class ?? ''} ${parsed.id ?? ''}`
  if (NOISE_MARKERS.test(marker)) return true

  if (inner.length < 120) return false
  const textChars = htmlToText(inner).replace(/\s+/g, '').length
  if (textChars < 60) return false
  return anchorTextLength(inner) / textChars >= LINK_TEXT_DENSITY
}

/** @returns non-space characters inside anchors, approximating link density. */
function anchorTextLength(html: string): number {
  let total = 0
  for (const match of html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a\s*>/gi)) {
    total += htmlToText(match[1] ?? '').replace(/\s+/g, '').length
  }
  return total
}

/**
 * Remove each matching element together with its content.
 * Malformed unclosed elements drop only their start tag so content survives.
 */
function removeElements(
  html: string,
  tags: ReadonlySet<string>,
  predicate?: (attrs: string, inner: string) => boolean,
): string {
  const tokens = tokenizeTags(html)
  let output = ''
  let cursor = 0

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.closing || !tags.has(token.name)) continue

    const closeIndex = VOID_TAGS.has(token.name) || isSelfClosing(token.attrs)
      ? undefined
      : findMatchingClose(tokens, index)
    const innerStart = token.index + token.full.length
    const innerEnd = closeIndex === undefined ? html.length : tokens[closeIndex]!.index
    if (predicate !== undefined && !predicate(token.attrs, html.slice(innerStart, innerEnd))) continue

    output += html.slice(cursor, token.index)
    if (closeIndex === undefined) {
      // Either a void element or malformed markup: drop only the start tag.
      cursor = innerStart
      continue
    }
    const close = tokens[closeIndex]!
    cursor = close.index + close.full.length
    index = closeIndex
  }

  return output + html.slice(cursor)
}

/** @returns the index of the closing token, or undefined when unclosed. */
function findMatchingClose(tokens: readonly TagToken[], openIndex: number): number | undefined {
  const open = tokens[openIndex]!
  let depth = 1
  for (let index = openIndex + 1; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.name !== open.name) continue
    if (token.closing) {
      depth--
      if (depth === 0) return index
    } else if (!VOID_TAGS.has(token.name) && !isSelfClosing(token.attrs)) {
      depth++
    }
  }
  return undefined
}

/** @returns the inner HTML of the largest top-level element with this name. */
function largestElementInner(html: string, tagName: string): { readonly inner: string } | undefined {
  const tokens = tokenizeTags(html)
  let best: { readonly inner: string; readonly length: number } | undefined

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.closing || token.name !== tagName) continue
    if (VOID_TAGS.has(tagName) || isSelfClosing(token.attrs)) continue
    const closeIndex = findMatchingClose(tokens, index)
    if (closeIndex === undefined) continue

    const close = tokens[closeIndex]!
    const innerStart = token.index + token.full.length
    const length = close.index - innerStart
    if (best === undefined || length > best.length) {
      best = { inner: html.slice(innerStart, close.index), length }
    }
    index = closeIndex
  }

  return best === undefined ? undefined : { inner: best.inner }
}

/** Tokenize start and end tags; text between tokens is left untouched. */
function tokenizeTags(html: string): TagToken[] {
  const tokens: TagToken[] = []
  TAG_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TAG_PATTERN.exec(html)) !== null) {
    tokens.push({
      closing: match[1] === '/',
      name: match[2]!.toLowerCase(),
      attrs: match[3] ?? '',
      full: match[0],
      index: match.index,
    })
  }
  return tokens
}

/** @returns whether an attribute string ends in `/>`. */
function isSelfClosing(attrs: string): boolean {
  return /\/\s*$/.test(attrs)
}

/** @returns the flattened text length of one HTML fragment. */
function textLength(html: string): number {
  return htmlToText(html).length
}

/** @returns the text of the first `<h1>`, when present. */
function readFirstHeading(html: string): string | undefined {
  const match = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(html)
  if (match?.[1] === undefined) return undefined
  return htmlToText(match[1])
}

interface MetaFields {
  readonly title?: string
  readonly description?: string
  readonly siteName?: string
  readonly author?: string
  readonly publishedAt?: string
}

function readMeta(html: string): MetaFields {
  const fields: {
    title?: string
    description?: string
    siteName?: string
    author?: string
    publishedAt?: string
  } = {}
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = readAttributes(match[0])
    const key = (attrs.property ?? attrs.name)?.toLowerCase()
    const content = attrs.content
    if (key === undefined || content === undefined || content.trim().length === 0) continue
    if (key === 'og:title' || key === 'twitter:title') fields.title ??= content
    if (key === 'og:description' || key === 'description') fields.description ??= content
    if (key === 'og:site_name') fields.siteName ??= content
    if (key === 'author' || key === 'article:author') fields.author ??= content
    if (key === 'article:published_time' || key === 'date') fields.publishedAt ??= content
  }
  return fields
}

function readMetaContent(html: string, attribute: 'name' | 'property', value: string): string | undefined {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = readAttributes(match[0])
    if (attrs[attribute]?.toLowerCase() !== value.toLowerCase()) continue
    const content = attrs.content
    if (content !== undefined && content.trim().length > 0) return content
  }
  return undefined
}

function readTitleTag(html: string): string | undefined {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  return match?.[1]
}

function readCanonicalUrl(html: string, baseUrl: string): string | undefined {
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = readAttributes(match[0])
    if (attrs.rel?.toLowerCase() !== 'canonical') continue
    const href = attrs.href
    if (href === undefined) continue
    return canonicalizeUrl(href.trim(), baseUrl)
  }
  return undefined
}

function readAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  const body = tag.replace(/^<\s*[^\s/>]+/, '').replace(/\/?\s*>$/, '')
  for (const match of body.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = match[1]?.toLowerCase()
    if (name === undefined) continue
    attributes[name] = match[2] ?? match[3] ?? match[4] ?? ''
  }
  return attributes
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi, (whole, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower.startsWith('#x') || lower.startsWith('#X')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return decodeCodePoint(code, whole)
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return decodeCodePoint(code, whole)
    }
    return NAMED_ENTITIES[entity] ?? NAMED_ENTITIES[lower] ?? whole
  })
}

function decodeCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return fallback
  try {
    return String.fromCodePoint(code)
  } catch {
    return fallback
  }
}

function normalizeText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function truncate(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars)
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}
