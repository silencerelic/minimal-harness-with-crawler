/**
 * Bounded concurrent crawl service (`ctx.crawl`). It turns a topic into
 * rule-generated search queries, follows same-site links for a limited depth,
 * extracts pages without a model, and writes every outcome to a JSONL dataset
 * with provenance.
 * @module @agent-crawler/crawl
 */

import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../error/index.ts'
import { extractPage } from '../extract/index.ts'
import { mapLimit } from '../util/concurrency.ts'
import { canonicalizeUrl } from '../util/url.ts'
import type { WebSearchBackendOutcome, WebSearchSource } from '../web/index.ts'
import { JsonlWriter } from './jsonl.ts'
import type {
  CrawlDocumentRecord,
  CrawlFailureRecord,
  CrawlFailureSummary,
  CrawlRequest,
  CrawlResult,
  CrawlSearchFailureRecord,
  CrawlSearchFailureSummary,
  CrawlSourceRef,
} from './types.ts'

export type {
  CrawlDocumentRecord,
  CrawlFailureRecord,
  CrawlFailureSummary,
  CrawlRecord,
  CrawlRequest,
  CrawlResult,
  CrawlSearchFailureRecord,
  CrawlSearchFailureSummary,
  CrawlSourceRef,
} from './types.ts'
export { JsonlWriter } from './jsonl.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    crawl: CrawlService
  }
}

/** Default directory for JSONL data assets, relative to the process cwd. */
export const DEFAULT_OUTPUT_DIR = 'data'

/** Default rule-generated queries; `{topic}` is replaced with the request topic. */
export const DEFAULT_QUERY_TEMPLATES = [
  '{topic}',
  '{topic} 最新消息',
  '{topic} 官方',
  '{topic} 新闻',
  '{topic} 评测',
] as const

/** Default number of pages stored per task. */
export const DEFAULT_MAX_PAGES = 40

/** Default minimum extracted text; shorter pages are recorded as failures. */
export const DEFAULT_MIN_TEXT_CHARS = 200

/** Upper bound on caller-supplied search queries for one crawl. */
export const MAX_CRAWL_QUERIES = 8

/** Plugin config: crawl budget and politeness controls. */
export interface Config {
  /** Directory for JSONL data assets. */
  outputDir?: string
  /** Number of concurrent fetch workers. */
  concurrency?: number
  /** Hard cap on successfully stored documents per task. */
  maxPages?: number
  /** Maximum same-site link depth after the search seeds. */
  maxDepth?: number
  /** Delay between requests to the same host, in milliseconds. */
  perHostDelayMs?: number
  /** Per-request timeout, in milliseconds. */
  timeoutMs?: number
  /** Maximum links retained and followed from one page. */
  maxLinksPerPage?: number
  /** Maximum extracted text characters stored per document. */
  maxTextChars?: number
  /** Minimum extracted text characters; shorter pages become failure records. */
  minTextChars?: number
  /** Maximum sources requested from each search query. */
  searchMaxResults?: number
  /** Query templates; `{topic}` is replaced with the request topic. */
  queryTemplates?: string[]
}

export const Config: z<Config> = z.object({
  outputDir: z.string().default(DEFAULT_OUTPUT_DIR),
  concurrency: z.number().default(4),
  maxPages: z.number().default(DEFAULT_MAX_PAGES),
  maxDepth: z.number().default(1),
  perHostDelayMs: z.number().default(1_000),
  timeoutMs: z.number().default(20_000),
  maxLinksPerPage: z.number().default(20),
  maxTextChars: z.number().default(20_000),
  minTextChars: z.number().default(DEFAULT_MIN_TEXT_CHARS),
  searchMaxResults: z.number().default(8),
  queryTemplates: z.array(z.string()).default([...DEFAULT_QUERY_TEMPLATES]),
})

interface ResolvedConfig {
  readonly outputDir: string
  readonly concurrency: number
  readonly maxPages: number
  readonly maxDepth: number
  readonly perHostDelayMs: number
  readonly timeoutMs: number
  readonly maxLinksPerPage: number
  readonly maxTextChars: number
  readonly minTextChars: number
  readonly searchMaxResults: number
  readonly queryTemplates: readonly string[]
}

interface FrontierItem {
  readonly url: string
  readonly depth: number
  readonly query: string
  readonly discoveredBy: readonly string[]
}

type SearchOutcome =
  | {
    readonly ok: true
    readonly query: string
    readonly sources: readonly WebSearchSource[]
    readonly backends?: readonly WebSearchBackendOutcome[]
  }
  | { readonly ok: false; readonly query: string; readonly error: string }

type FetchOutcome =
  | { readonly ok: true; readonly record: CrawlDocumentRecord }
  | { readonly ok: false; readonly record: CrawlFailureRecord }

/** Crawl orchestration service, registered as `ctx.crawl`. */
export class CrawlService extends Service {
  static inject = ['web']

  static Config: z<Config> = Config

  private readonly config: ResolvedConfig
  private readonly hostLimiter: HostLimiter

  /**
   * @param ctx - the owning plugin context.
   * @param config - resolved crawl limits.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'crawl')
    this.config = resolveConfig(config)
    this.hostLimiter = new HostLimiter(this.config.perHostDelayMs)
  }

  /**
   * Run one topic crawl and persist every outcome.
   * @param request - the topic to research.
   * @param signal - optional cancellation for the whole crawl.
   * @returns counts, failures, sources, and the dataset path.
   */
  async run(request: CrawlRequest, signal?: AbortSignal): Promise<CrawlResult> {
    const topic = request.topic.trim()
    if (topic.length === 0) {
      throw new HarnessError('Crawl topic must be non-empty', 'CRAWL_INVALID_REQUEST')
    }
    throwIfAborted(signal)

    const site = resolveSite(request.site)
    const maxPages = resolveRequestMaxPages(request.maxPages, this.config.maxPages)
    const taskId = randomUUID()
    const startedAt = new Date().toISOString()
    const queries = resolveQueries(topic, this.config.queryTemplates, site, request.queries)
    const datasetPath = resolve(
      this.config.outputDir,
      `${slug(topic)}-${fileTimestamp(startedAt)}-${taskId.slice(0, 8)}.jsonl`,
    )
    const writer = await JsonlWriter.open(datasetPath)
    const seen = new Set<string>()
    const failures: CrawlFailureSummary[] = []
    const searchFailures: CrawlSearchFailureSummary[] = []
    const sources: CrawlSourceRef[] = []
    let filteredSources = 0
    let documents = 0

    try {
      const searchOutcomes = await mapLimit(
        queries,
        Math.min(this.config.concurrency, queries.length),
        (query) => this.searchOne(query, signal),
      )

      let frontier: FrontierItem[] = []
      for (const outcome of searchOutcomes) {
        if (!outcome.ok) {
          const record: CrawlSearchFailureRecord = {
            type: 'search-failure',
            taskId,
            topic,
            query: outcome.query,
            failedAt: new Date().toISOString(),
            error: outcome.error,
          }
          searchFailures.push({ query: outcome.query, error: outcome.error })
          await writer.write(record)
          continue
        }
        for (const backend of outcome.backends ?? []) {
          if (backend.ok) continue
          const error = describeBackendFailure(backend)
          const record: CrawlSearchFailureRecord = {
            type: 'search-failure',
            taskId,
            topic,
            query: outcome.query,
            provider: backend.id,
            failedAt: new Date().toISOString(),
            error,
          }
          searchFailures.push({ query: outcome.query, provider: backend.id, error })
          await writer.write(record)
        }
        for (const source of outcome.sources) {
          const url = canonicalizeUrl(source.url)
          if (url === undefined || seen.has(url)) continue
          if (site !== undefined && !isWithinSite(url, site)) {
            filteredSources++
            continue
          }
          seen.add(url)
          frontier.push({
            url,
            depth: 0,
            query: outcome.query,
            discoveredBy: source.foundBy ?? [],
          })
        }
      }

      if (frontier.length === 0) {
        const scope = site === undefined ? '' : ` within site "${site}"`
        const filtered = site !== undefined && filteredSources > 0
          ? ` (${filteredSources} search source(s) were outside the site)`
          : ''
        throw new HarnessError(
          `No sources found for crawl topic "${topic}"${scope}${filtered}`,
          'CRAWL_NO_SOURCES',
        )
      }

      let depth = 0
      while (frontier.length > 0 && depth <= this.config.maxDepth && documents < maxPages) {
        throwIfAborted(signal)
        const current = frontier.slice(0, maxPages - documents)
        const outcomes = await mapLimit(
          current,
          this.config.concurrency,
          (item) => this.fetchOne(taskId, topic, item, site, signal),
        )
        const next: FrontierItem[] = []

        for (const [index, outcome] of outcomes.entries()) {
          const item = current[index]
          if (item === undefined) continue
          if (!outcome.ok) {
            failures.push({
              url: outcome.record.url,
              depth: outcome.record.depth,
              error: outcome.record.error,
            })
            await writer.write(outcome.record)
            continue
          }

          documents++
          await writer.write(outcome.record)
          sources.push({
            url: outcome.record.finalUrl,
            ...(outcome.record.title.length === 0 ? {} : { title: outcome.record.title }),
          })

          if (depth >= this.config.maxDepth) continue
          for (const link of outcome.record.links.slice(0, this.config.maxLinksPerPage)) {
            if (next.length >= maxPages - documents) break
            const allowed = site === undefined
              ? sameSite(link, outcome.record.finalUrl)
              : isWithinSite(link, site)
            if (!allowed) continue
            const url = canonicalizeUrl(link)
            if (url === undefined || seen.has(url)) continue
            seen.add(url)
            next.push({ url, depth: depth + 1, query: item.query, discoveredBy: [] })
          }
        }

        frontier = next
        depth++
      }

      return {
        taskId,
        topic,
        datasetPath,
        startedAt,
        finishedAt: new Date().toISOString(),
        queries,
        ...(site === undefined ? {} : { site }),
        filteredSources,
        documents,
        failures,
        searchFailures,
        sources,
      }
    } finally {
      await writer.close()
    }
  }

  private async searchOne(
    query: string,
    signal: AbortSignal | undefined,
  ): Promise<SearchOutcome> {
    try {
      const result = await this.ctx.web.search(
        { query, maxResults: this.config.searchMaxResults },
        this.requestSignal(signal),
      )
      return {
        ok: true,
        query,
        sources: result.sources,
        ...(result.backends === undefined ? {} : { backends: result.backends }),
      }
    } catch (error) {
      throwIfAborted(signal)
      return { ok: false, query, error: errorMessage(error) }
    }
  }

  private async fetchOne(
    taskId: string,
    topic: string,
    item: FrontierItem,
    site: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<FetchOutcome> {
    try {
      const page = await this.hostLimiter.run(
        item.url,
        () => this.ctx.web.fetch({ url: item.url }, this.requestSignal(signal)),
      )
      if (site !== undefined && !isWithinSite(page.url, site)) {
        return {
          ok: false,
          record: failureRecord(
            taskId, topic, item, `Redirected outside site ${site}: ${page.url}`,
          ),
        }
      }
      if (page.statusCode < 200 || page.statusCode >= 300) {
        return {
          ok: false,
          record: failureRecord(
            taskId, topic, item, `HTTP ${page.statusCode}`,
          ),
        }
      }

      const extracted = extractPage({
        url: page.url,
        body: page.body,
        maxTextChars: this.config.maxTextChars,
      })

      const verification = verificationPageReason(extracted.title, extracted.text)
      if (verification !== undefined) {
        return { ok: false, record: failureRecord(taskId, topic, item, verification) }
      }
      const textLength = extracted.text.trim().length
      if (textLength < this.config.minTextChars) {
        return {
          ok: false,
          record: failureRecord(
            taskId,
            topic,
            item,
            `Extracted text too short (${textLength} < ${this.config.minTextChars} chars)`,
          ),
        }
      }

      const record: CrawlDocumentRecord = {
        type: 'document',
        taskId,
        topic,
        query: item.query,
        url: item.url,
        finalUrl: page.url,
        depth: item.depth,
        fetchedAt: new Date().toISOString(),
        statusCode: page.statusCode,
        contentType: page.body.kind,
        truncated: page.truncated,
        textTruncated: extracted.textTruncated,
        contentHash: createHash('sha256').update(page.body.content).digest('hex'),
        title: extracted.title,
        text: extracted.text,
        links: extracted.links.slice(0, this.config.maxLinksPerPage),
        ...(item.discoveredBy.length === 0 ? {} : { discoveredBy: item.discoveredBy }),
        ...(extracted.canonicalUrl === undefined ? {} : { canonicalUrl: extracted.canonicalUrl }),
        ...(extracted.siteName === undefined ? {} : { siteName: extracted.siteName }),
        ...(extracted.author === undefined ? {} : { author: extracted.author }),
        ...(extracted.publishedAt === undefined ? {} : { publishedAt: extracted.publishedAt }),
        ...(extracted.description === undefined ? {} : { description: extracted.description }),
      }
      return { ok: true, record }
    } catch (error) {
      throwIfAborted(signal)
      return {
        ok: false,
        record: failureRecord(taskId, topic, item, errorMessage(error)),
      }
    }
  }

  private requestSignal(signal: AbortSignal | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  }
}

/**
 * Build deduplicated queries from the configured templates. A site
 * restriction becomes a `site:` qualifier so the search provider targets the
 * requested host instead of returning results the crawler would filter out.
 */
/**
 * Resolve the query list for one crawl.
 * Caller-supplied queries replace the rule-generated templates; the `site`
 * qualifier is still applied when a query does not already contain one.
 */
function resolveQueries(
  topic: string,
  templates: readonly string[],
  site: string | undefined,
  requested: readonly string[] | undefined,
): string[] {
  if (requested === undefined) return buildQueries(topic, templates, site)
  if (requested.length === 0) {
    throw new HarnessError('Crawl queries must be a non-empty list', 'CRAWL_INVALID_REQUEST')
  }
  if (requested.length > MAX_CRAWL_QUERIES) {
    throw new HarnessError(
      `Crawl queries accepts at most ${MAX_CRAWL_QUERIES} entries`,
      'CRAWL_INVALID_REQUEST',
    )
  }

  const qualifier = site === undefined ? undefined : `site:${site}`
  const queries: string[] = []
  const seen = new Set<string>()
  for (const raw of requested) {
    if (typeof raw !== 'string') {
      throw new HarnessError('Every crawl query must be a string', 'CRAWL_INVALID_REQUEST')
    }
    const text = raw.replace(/\s+/g, ' ').trim()
    if (text.length === 0) {
      throw new HarnessError('Every crawl query must be non-empty', 'CRAWL_INVALID_REQUEST')
    }
    const query = qualify(text, qualifier)
    if (seen.has(query)) continue
    seen.add(query)
    queries.push(query)
  }
  return queries
}

/** Build the rule-generated queries from the configured templates. */
function buildQueries(topic: string, templates: readonly string[], site: string | undefined): string[] {
  const qualifier = site === undefined ? undefined : `site:${site}`
  const queries: string[] = []
  const seen = new Set<string>()
  for (const template of templates) {
    const text = template.replaceAll('{topic}', topic).replace(/\s+/g, ' ').trim()
    if (text.length === 0) continue
    const query = qualify(text, qualifier)
    if (seen.has(query)) continue
    seen.add(query)
    queries.push(query)
  }
  return queries
}

/** Append a `site:` qualifier unless the query already carries one. */
function qualify(text: string, qualifier: string | undefined): string {
  return qualifier === undefined || /\bsite:/i.test(text) ? text : `${qualifier} ${text}`
}

/** Validate every deployment-varying crawl setting. */
function resolveConfig(config: Config): ResolvedConfig {
  const outputDir = config.outputDir ?? DEFAULT_OUTPUT_DIR
  if (outputDir.trim().length === 0) {
    throw new HarnessError('outputDir must be non-empty', 'CRAWL_INVALID_CONFIG')
  }
  const queryTemplates = (config.queryTemplates ?? [...DEFAULT_QUERY_TEMPLATES])
    .map((template) => template.trim())
  if (queryTemplates.length === 0 || queryTemplates.some((template) => template.length === 0)) {
    throw new HarnessError('queryTemplates must be a non-empty list of non-empty strings', 'CRAWL_INVALID_CONFIG')
  }

  const maxTextChars = integer('maxTextChars', config.maxTextChars ?? 20_000, 1_000, 500_000)
  const minTextChars = integer(
    'minTextChars',
    config.minTextChars ?? DEFAULT_MIN_TEXT_CHARS,
    0,
    maxTextChars,
  )

  return {
    outputDir,
    concurrency: integer('concurrency', config.concurrency ?? 4, 1, 64),
    maxPages: integer('maxPages', config.maxPages ?? DEFAULT_MAX_PAGES, 1, 500),
    maxDepth: integer('maxDepth', config.maxDepth ?? 1, 0, 5),
    perHostDelayMs: integer('perHostDelayMs', config.perHostDelayMs ?? 1_000, 0, 60_000),
    timeoutMs: integer('timeoutMs', config.timeoutMs ?? 20_000, 1_000, 120_000),
    maxLinksPerPage: integer('maxLinksPerPage', config.maxLinksPerPage ?? 20, 0, 100),
    maxTextChars,
    minTextChars,
    searchMaxResults: integer('searchMaxResults', config.searchMaxResults ?? 8, 1, 20),
    queryTemplates,
  }
}

function integer(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HarnessError(`${name} must be an integer between ${min} and ${max}`, 'CRAWL_INVALID_CONFIG')
  }
  return value
}

/** Normalize a request site to a lowercase host without a `www.` prefix. */
function resolveSite(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const value = raw.trim()
  if (value.length === 0) {
    throw new HarnessError('Crawl site must be non-empty', 'CRAWL_INVALID_REQUEST')
  }
  let url: URL
  try {
    url = new URL(value.includes('://') ? value : `https://${value}`)
  } catch {
    throw new HarnessError(`Crawl site is not a valid host or URL: ${value}`, 'CRAWL_INVALID_REQUEST')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HarnessError(`Crawl site must use http or https: ${value}`, 'CRAWL_INVALID_REQUEST')
  }
  return hostnameKey(url.href)
}

/** Validate a per-run page cap, falling back to the configured value. */
function resolveRequestMaxPages(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1 || value > 500) {
    throw new HarnessError('maxPages must be an integer between 1 and 500', 'CRAWL_INVALID_REQUEST')
  }
  return value
}

/** @returns whether a URL belongs to the site or one of its subdomains. */
function isWithinSite(url: string, site: string): boolean {
  try {
    const host = hostnameKey(url)
    return host === site || host.endsWith(`.${site}`)
  } catch {
    return false
  }
}

function failureRecord(
  taskId: string,
  topic: string,
  item: FrontierItem,
  error: string,
): CrawlFailureRecord {
  return {
    type: 'failure',
    taskId,
    topic,
    query: item.query,
    url: item.url,
    depth: item.depth,
    failedAt: new Date().toISOString(),
    error,
    ...(item.discoveredBy.length === 0 ? {} : { discoveredBy: item.discoveredBy }),
  }
}

/** Render one partial fused-search failure for the JSONL record. */
function describeBackendFailure(backend: WebSearchBackendOutcome): string {
  const code = backend.errorCode === undefined ? '' : `${backend.errorCode}: `
  const detail = backend.error === undefined ? 'search backend failed' : backend.error
  return `${code}${detail}`
}

/** Titles that identify a bot-check or login interstitial instead of content. */
const VERIFICATION_TITLE =
  /^(?:验证码|安全验证|人机验证|安全限制|just a moment\.{0,3}|attention required!?|access denied|forbidden)$/i

/** Body fragments that only appear on bot-check or verification interstitials. */
const VERIFICATION_TEXT_MARKERS = [
  '完成验证后即可继续访问',
  '拖动下方滑块完成拼图',
  'please complete the security check',
  'verify you are human',
  'enable javascript and cookies to continue',
  'unusual traffic from your computer network',
] as const

/**
 * Detect a bot-check, captcha, or login interstitial.
 * @param title - extracted page title.
 * @param text - extracted body text.
 * @returns a human-readable reason, or undefined for normal content.
 */
export function verificationPageReason(title: string, text: string): string | undefined {
  const normalizedTitle = title.trim()
  if (VERIFICATION_TITLE.test(normalizedTitle)) {
    return `Verification page: "${normalizedTitle}"`
  }
  const head = text.slice(0, 2_000).toLowerCase()
  const marker = VERIFICATION_TEXT_MARKERS.find((candidate) => head.includes(candidate))
  if (marker !== undefined) {
    return `Verification page marker: "${marker}"`
  }
  return undefined
}

function sameSite(left: string, right: string): boolean {
  try {
    return hostnameKey(left) === hostnameKey(right)
  } catch {
    return false
  }
}

function hostnameKey(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
}

function slug(topic: string): string {
  const value = topic
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return value.length === 0 ? 'crawl' : value
}

function fileTimestamp(iso: string): string {
  return iso.replace(/[:.]/g, '-')
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new HarnessError('Crawl was cancelled', 'CRAWL_CANCELLED')
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Serialize requests per host and enforce a minimum gap between them. */
class HostLimiter {
  private readonly chains = new Map<string, Promise<void>>()
  private readonly finishedAt = new Map<string, number>()

  constructor(private readonly delayMs: number) {}

  async run<T>(url: string, task: () => Promise<T>): Promise<T> {
    let host: string
    try {
      host = new URL(url).hostname.toLowerCase()
    } catch {
      return task()
    }
    const previous = this.chains.get(host) ?? Promise.resolve()
    const current = previous.then(async () => {
      if (this.delayMs > 0) {
        const finished = this.finishedAt.get(host)
        if (finished !== undefined) {
          const wait = this.delayMs - (Date.now() - finished)
          if (wait > 0) await sleep(wait)
        }
      }
      try {
        return await task()
      } finally {
        this.finishedAt.set(host, Date.now())
      }
    })
    this.chains.set(host, current.then(() => undefined, () => undefined))
    return current
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

/** Service instance, exported as the default plugin. */
export default CrawlService
