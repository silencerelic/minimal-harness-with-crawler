/**
 * Offline tests for the crawl service and its model-facing tool. A fake search
 * provider supplies seeds, a fake fetch provider serves a small site graph, and
 * every assertion reads the resulting JSONL asset.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

import WebRuntime from '../lib/core/web/index.js'
import { HarnessError } from '../lib/core/error/index.js'
import CrawlService, { MAX_CRAWL_QUERIES, verificationPageReason } from '../lib/core/crawl/index.js'
import SystemPrompt from '../lib/core/system-prompt/index.js'
import ToolsService from '../lib/core/tools/index.js'
import * as toolCrawl from '../lib/plugins/tools/crawl/index.js'

const fakeAgent = { id: 'agent-1', sessionId: 'session-1' }

const PAGES = new Map([
  ['https://a.example/start', { ...html('A start', 'Alpha &amp; beta', '/next'), publishedAt: '2026-04-03' }],
  ['https://b.example/start', html('B start', 'Bravo page')],
  ['https://a.example/next', html('A next', 'Second page', '/deep')],
  ['https://a.example/deep', html('A deep', 'Should not be fetched')],
  ['https://m.a.example/start', html('A mobile', 'Mobile page')],
])

function html(title, text, link) {
  return {
    url: '',
    statusCode: 200,
    body: {
      kind: 'html',
      content: `<html><head><title>${title}</title></head><body>`
        + `<p>${text}</p>`
        + (link === undefined ? '' : `<a href="${link}">next</a>`)
        + '</body></html>',
    },
    truncated: false,
  }
}

function fakeSearch(result) {
  return {
    id: 'fake-search',
    available: () => true,
    async search(request) {
      result.queries.push(request.query)
      return {
        sources: [
          { url: 'https://a.example/start', title: 'A' },
          { url: 'https://b.example/start', title: 'B' },
          { url: 'https://c.example/start', title: 'C' },
        ],
        truncated: false,
      }
    },
  }
}

function fakeFetch(result) {
  return {
    id: 'fake-fetch',
    available: () => true,
    async fetch(request) {
      result.active++
      result.peak = Math.max(result.peak, result.active)
      result.fetched.push(request.url)
      try {
        await new Promise((resolve) => setTimeout(resolve, 5))
        if (request.url === 'https://c.example/start') throw new Error('boom')
        const page = PAGES.get(request.url)
        if (page === undefined) throw new Error(`unexpected URL: ${request.url}`)
        return { ...page, url: request.url }
      } finally {
        result.active--
      }
    },
  }
}

async function mountCrawl(outputDir, fetchResult) {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {})
  await ctx.plugin(CrawlService, {
    outputDir,
    concurrency: 2,
    maxPages: 10,
    maxDepth: 1,
    perHostDelayMs: 0,
    timeoutMs: 1_000,
    maxLinksPerPage: 10,
    maxTextChars: 5_000,
    minTextChars: 0,
    searchMaxResults: 5,
    queryTemplates: ['{topic}'],
  })
  return ctx
}

test('fused crawl records backend provenance and partial failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-fusion-'))
  const fetchResult = { active: 0, peak: 0, fetched: [] }
  const ctx = await mountCrawl(dir, fetchResult)
  const sources = [
    { url: 'https://a.example/start', title: 'A' },
    { url: 'https://b.example/start', title: 'B' },
  ]
  ctx.web.registerSearchProvider({
    id: 'tavily-like',
    available: () => true,
    async search() {
      return { sources, truncated: false }
    },
  })
  ctx.web.registerSearchProvider({
    id: 'deepseek-like',
    available: () => true,
    async search() {
      return { sources, truncated: false }
    },
  })
  ctx.web.registerSearchProvider({
    id: 'broken',
    available: () => true,
    async search() {
      throw new HarnessError('upstream timeout', 'WEB_SEARCH_TIMEOUT')
    },
  })
  ctx.web.registerFetchProvider(fakeFetch(fetchResult))
  ctx.web.selectSearchProviders(['tavily-like', 'deepseek-like', 'broken'])

  try {
    const result = await ctx.crawl.run({ topic: '融合' })
    assert.equal(result.documents, 3)
    assert.equal(result.searchFailures.length, 1)
    assert.equal(result.searchFailures[0].provider, 'broken')
    assert.match(result.searchFailures[0].error, /WEB_SEARCH_TIMEOUT/)

    const records = (await readFile(result.datasetPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const start = records.find((record) => record.type === 'document' && record.url === 'https://a.example/start')
    assert.deepEqual(start.discoveredBy, ['tavily-like', 'deepseek-like'])
    const next = records.find((record) => record.type === 'document' && record.url === 'https://a.example/next')
    assert.equal(next.discoveredBy, undefined)
    const searchFailure = records.find((record) => record.type === 'search-failure')
    assert.equal(searchFailure.provider, 'broken')
    assert.match(searchFailure.error, /WEB_SEARCH_TIMEOUT/)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('document records store the fetch provider that served the page', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-fetchby-'))
  const fetchResult = { active: 0, peak: 0, fetched: [] }
  const ctx = await mountCrawl(dir, fetchResult)
  ctx.web.registerSearchProvider(fakeSearch({ queries: [] }))
  ctx.web.registerFetchProvider({
    id: 'exhausted',
    available: () => true,
    async fetch() {
      throw new HarnessError(
        'Firecrawl scrape returned HTTP 402: credit exhausted',
        'WEB_FETCH_HTTP_ERROR',
      )
    },
  })
  ctx.web.registerFetchProvider(fakeFetch(fetchResult))
  ctx.web.selectFetchProviders(['exhausted', 'fake-fetch'])

  try {
    const result = await ctx.crawl.run({ topic: '兜底' })
    const records = (await readFile(result.datasetPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const documents = records.filter((record) => record.type === 'document')
    assert.equal(documents.length, 3)
    for (const document of documents) assert.equal(document.fetchedBy, 'fake-fetch')
    const failed = records.find((record) => record.type === 'failure')
    assert.match(failed.error, /All web fetch providers failed/)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('crawl follows same-site links with bounded concurrency and writes provenance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-'))
  const searchResult = { queries: [] }
  const fetchResult = { active: 0, peak: 0, fetched: [] }
  const ctx = await mountCrawl(dir, fetchResult)
  ctx.web.registerSearchProvider(fakeSearch(searchResult))
  ctx.web.registerFetchProvider(fakeFetch(fetchResult))

  try {
    const result = await ctx.crawl.run({ topic: '影之刃零' })
    assert.equal(searchResult.queries.length, 1)
    assert.equal(searchResult.queries[0], '影之刃零')
    assert.equal(result.documents, 3)
    assert.equal(result.failures.length, 1)
    assert.equal(result.searchFailures.length, 0)
    assert.equal(fetchResult.peak, 2)
    assert.deepEqual(fetchResult.fetched.sort(), [
      'https://a.example/next',
      'https://a.example/start',
      'https://b.example/start',
      'https://c.example/start',
    ])
    assert.equal(
      fetchResult.fetched.filter((url) => url === 'https://a.example/next').length,
      1,
      'canonical URL variants must be fetched once',
    )

    const records = (await readFile(result.datasetPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const documents = records.filter((record) => record.type === 'document')
    const failures = records.filter((record) => record.type === 'failure')
    assert.equal(documents.length, 3)
    assert.equal(failures.length, 1)

    const start = documents.find((record) => record.url === 'https://a.example/start')
    assert.equal(start.title, 'A start')
    assert.equal(start.publishedAt, '2026-04-03')
    assert.ok(Number.isFinite(Date.parse(start.fetchedAt)))
    assert.match(start.text, /Alpha & beta/)
    assert.match(start.contentHash, /^[a-f0-9]{64}$/)
    assert.equal(start.depth, 0)
    assert.equal(start.query, '影之刃零')
    assert.equal(start.statusCode, 200)
    assert.equal(start.contentType, 'html')

    const next = documents.find((record) => record.url === 'https://a.example/next')
    assert.equal(next.depth, 1)
    assert.match(next.text, /Second page/)
    assert.ok(!fetchResult.fetched.includes('https://a.example/deep'), 'maxDepth stops depth 2')
    assert.equal(failures[0].url, 'https://c.example/start')
    assert.match(failures[0].error, /boom/)
    assert.equal(result.sources.length, 3)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('crawl stores at most maxPages documents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-'))
  const fetchResult = { active: 0, peak: 0, fetched: [] }
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {})
  await ctx.plugin(CrawlService, {
    outputDir: dir,
    concurrency: 1,
    maxPages: 1,
    maxDepth: 0,
    perHostDelayMs: 0,
    timeoutMs: 1_000,
    minTextChars: 0,
    queryTemplates: ['{topic}'],
  })
  ctx.web.registerSearchProvider(fakeSearch({ queries: [] }))
  ctx.web.registerFetchProvider(fakeFetch(fetchResult))

  try {
    const result = await ctx.crawl.run({ topic: '影之刃零' })
    assert.equal(result.documents, 1)
    assert.equal(fetchResult.fetched.length, 1)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('site restriction keeps the host and its subdomains, filtering other seeds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-'))
  const fetchResult = { active: 0, peak: 0, fetched: [] }
  const ctx = await mountCrawl(dir, fetchResult)
  const queries = []
  ctx.web.registerSearchProvider({
    id: 'site-search',
    available: () => true,
    async search(request) {
      queries.push(request.query)
      return {
        sources: [
          { url: 'https://a.example/start', title: 'A' },
          { url: 'https://m.a.example/start', title: 'A mobile' },
          { url: 'https://b.example/start', title: 'B' },
        ],
        truncated: false,
      }
    },
  })
  ctx.web.registerFetchProvider(fakeFetch(fetchResult))

  try {
    const result = await ctx.crawl.run({ topic: '影之刃零', site: 'a.example' })
    assert.equal(result.site, 'a.example')
    assert.deepEqual(queries, ['site:a.example 影之刃零'])
    assert.equal(result.filteredSources, 1)
    assert.equal(result.documents, 3)
    assert.deepEqual(fetchResult.fetched.sort(), [
      'https://a.example/next',
      'https://a.example/start',
      'https://m.a.example/start',
    ])
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a per-run maxPages overrides the configured cap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-'))
  const fetchResult = { active: 0, peak: 0, fetched: [] }
  const ctx = await mountCrawl(dir, fetchResult)
  ctx.web.registerSearchProvider(fakeSearch({ queries: [] }))
  ctx.web.registerFetchProvider(fakeFetch(fetchResult))

  try {
    const result = await ctx.crawl.run({ topic: '影之刃零', maxPages: 1 })
    assert.equal(result.documents, 1)
    assert.equal(fetchResult.fetched.length, 1)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a redirect outside the requested site becomes a failure, not a document', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-'))
  const ctx = await mountCrawl(dir, { active: 0, peak: 0, fetched: [] })
  ctx.web.registerSearchProvider(fakeSearch({ queries: [] }))
  ctx.web.registerFetchProvider({
    id: 'redirect-fetch',
    available: () => true,
    async fetch() {
      return { ...html('Off site', 'Should not be stored'), url: 'https://b.example/start' }
    },
  })

  try {
    const result = await ctx.crawl.run({ topic: '影之刃零', site: 'a.example' })
    assert.equal(result.documents, 0)
    assert.equal(result.sources.length, 0)
    assert.equal(result.failures.length, 1)
    assert.match(result.failures[0].error, /Redirected outside site a\.example/)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('invalid site and maxPages requests fail before searching', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-'))
  const fetchResult = { active: 0, peak: 0, fetched: [] }
  const ctx = await mountCrawl(dir, fetchResult)
  ctx.web.registerSearchProvider(fakeSearch({ queries: [] }))
  ctx.web.registerFetchProvider(fakeFetch(fetchResult))

  try {
    await assert.rejects(
      ctx.crawl.run({ topic: '影之刃零', site: '   ' }),
      (error) => error.code === 'CRAWL_INVALID_REQUEST',
    )
    await assert.rejects(
      ctx.crawl.run({ topic: '影之刃零', maxPages: 0 }),
      (error) => error.code === 'CRAWL_INVALID_REQUEST',
    )
    assert.equal(fetchResult.fetched.length, 0)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('caller-supplied queries replace templates and keep the site qualifier', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-queries-'))
  const recorded = []
  const fetchResult = { active: 0, peak: 0, fetched: [] }
  const ctx = await mountCrawl(dir, fetchResult)
  ctx.web.registerSearchProvider({
    id: 'query-search',
    available: () => true,
    async search(request) {
      recorded.push(request.query)
      return {
        sources: [{ url: 'https://a.example/start', title: 'A' }],
        truncated: false,
      }
    },
  })
  ctx.web.registerFetchProvider(fakeFetch(fetchResult))

  try {
    const result = await ctx.crawl.run({
      topic: '蔡徐坤 二级功法',
      site: 'a.example',
      maxPages: 1,
      queries: ['宗门第二招 梗', 'What a Day 二级功法', '宗门第二招 梗'],
    })
    assert.deepEqual(recorded, [
      'site:a.example 宗门第二招 梗',
      'site:a.example What a Day 二级功法',
    ])
    assert.deepEqual(result.queries, recorded)
    assert.equal(result.documents, 1)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('invalid caller-supplied queries fail before searching', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-queries-'))
  const recorded = []
  const fetchResult = { active: 0, peak: 0, fetched: [] }
  const ctx = await mountCrawl(dir, fetchResult)
  ctx.web.registerSearchProvider({
    id: 'query-search',
    available: () => true,
    async search(request) {
      recorded.push(request.query)
      return { sources: [], truncated: false }
    },
  })
  ctx.web.registerFetchProvider(fakeFetch(fetchResult))

  try {
    await assert.rejects(
      ctx.crawl.run({ topic: '影之刃零', queries: [] }),
      (error) => error.code === 'CRAWL_INVALID_REQUEST',
    )
    await assert.rejects(
      ctx.crawl.run({ topic: '影之刃零', queries: ['   '] }),
      (error) => error.code === 'CRAWL_INVALID_REQUEST',
    )
    const tooMany = Array.from({ length: MAX_CRAWL_QUERIES + 1 }, (_, index) => `query ${index}`)
    await assert.rejects(
      ctx.crawl.run({ topic: '影之刃零', queries: tooMany }),
      (error) => error.code === 'CRAWL_INVALID_REQUEST'
        && error.message.includes(String(MAX_CRAWL_QUERIES)),
    )
    assert.deepEqual(recorded, [])
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a site with no matching sources fails with the filtered count', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-'))
  const ctx = await mountCrawl(dir, { active: 0, peak: 0, fetched: [] })
  ctx.web.registerSearchProvider({
    id: 'offsite-search',
    available: () => true,
    async search() {
      return {
        sources: [{ url: 'https://b.example/start', title: 'B' }],
        truncated: false,
      }
    },
  })
  ctx.web.registerFetchProvider(fakeFetch({ active: 0, peak: 0, fetched: [] }))

  try {
    await assert.rejects(
      ctx.crawl.run({ topic: '影之刃零', site: 'a.example' }),
      (error) => error.code === 'CRAWL_NO_SOURCES'
        && /within site "a\.example"/.test(error.message)
        && /1 search source\(s\) were outside the site/.test(error.message),
    )
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('crawl_topic is registered and returns a usable dataset summary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-tool-'))
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, { persona: 'You are a research assistant.' })
  await ctx.plugin(ToolsService)
  await ctx.plugin(WebRuntime, {})
  await ctx.plugin(CrawlService, {
    outputDir: dir,
    concurrency: 1,
    maxPages: 1,
    maxDepth: 0,
    perHostDelayMs: 0,
    timeoutMs: 1_000,
    minTextChars: 0,
    queryTemplates: ['{topic}'],
  })
  await ctx.plugin(toolCrawl, { summarySources: 1 })
  const searchResult = { queries: [] }
  ctx.web.registerSearchProvider(fakeSearch(searchResult))
  ctx.web.registerFetchProvider(fakeFetch({ active: 0, peak: 0, fetched: [] }))

  try {
    const schemas = ctx.tools.schemas()
    assert.deepEqual(schemas.map((schema) => schema.name), ['crawl_topic'])
    const crawlSchema = schemas[0]
    assert.equal(crawlSchema.parameters.properties.queries.maxItems, MAX_CRAWL_QUERIES)
    assert.match(ctx.systemPrompt.assemble(), /crawl_topic/)

    const [result] = await ctx.tools.execute(
      [{ id: 'crawl-1', name: 'crawl_topic', args: { topic: '影之刃零' } }],
      { agent: fakeAgent },
    )
    assert.equal(result.isError, false)
    assert.match(result.content[0].text, /Crawled 1 page\(s\)/)
    assert.match(result.content[0].text, /Dataset: .*\.jsonl/)
    assert.match(result.content[0].text, /https:\/\/a\.example\/start/)
    const datasetLine = result.content[0].text.split('\n').find((line) => line.startsWith('Dataset: '))
    assert.ok(datasetLine)
    const datasetPath = datasetLine.slice('Dataset: '.length)
    const lines = (await readFile(datasetPath, 'utf8')).trim().split('\n')
    assert.equal(lines.length, 1)
    assert.equal(JSON.parse(lines[0]).type, 'document')

    const [second] = await ctx.tools.execute(
      [{
        id: 'crawl-2',
        name: 'crawl_topic',
        args: {
          topic: '蔡徐坤 二级功法',
          queries: ['宗门第二招 梗', 'What a Day 二级功法'],
        },
      }],
      { agent: fakeAgent },
    )
    assert.equal(second.isError, false)
    assert.match(second.content[0].text, /Queries: 宗门第二招 梗 \| What a Day 二级功法/)
    assert.deepEqual(searchResult.queries, [
      '影之刃零',
      '宗门第二招 梗',
      'What a Day 二级功法',
    ])
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('short pages and verification interstitials become failures, not documents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-gate-'))
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {})
  await ctx.plugin(CrawlService, {
    outputDir: dir,
    concurrency: 1,
    maxPages: 5,
    maxDepth: 0,
    perHostDelayMs: 0,
    timeoutMs: 1_000,
    minTextChars: 200,
    queryTemplates: ['{topic}'],
  })
  const pages = new Map([
    ['https://short.example/s', html('Short', 'tiny')],
    ['https://gate.example/g', html('验证码', 'x'.repeat(300))],
    ['https://good.example/a', html('Good article', 'y'.repeat(300))],
  ])
  ctx.web.registerSearchProvider({
    id: 'gate-search',
    available: () => true,
    async search() {
      return {
        sources: [...pages.keys()].map((url) => ({ url, title: url })),
        truncated: false,
      }
    },
  })
  ctx.web.registerFetchProvider({
    id: 'gate-fetch',
    available: () => true,
    async fetch(request) {
      const page = pages.get(request.url)
      if (page === undefined) throw new Error(`unexpected URL: ${request.url}`)
      return { ...page, url: request.url }
    },
  })

  try {
    const result = await ctx.crawl.run({ topic: '影之刃零' })
    assert.equal(result.documents, 1)
    assert.equal(result.failures.length, 2)
    assert.deepEqual(result.failures.map((failure) => failure.url).sort(), [
      'https://gate.example/g',
      'https://short.example/s',
    ])
    assert.ok(result.failures.some((failure) => /too short \(4 < 200 chars\)/.test(failure.error)))
    assert.ok(result.failures.some((failure) => /Verification page: "验证码"/.test(failure.error)))

    const records = (await readFile(result.datasetPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.deepEqual(records.map((record) => record.type).sort(), ['document', 'failure', 'failure'])
    assert.equal(records.find((record) => record.type === 'document')?.url, 'https://good.example/a')
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('verificationPageReason matches captchas and ignores normal pages', () => {
  assert.equal(verificationPageReason('验证码', ''), 'Verification page: "验证码"')
  assert.equal(
    verificationPageReason('Just a moment...', ''),
    'Verification page: "Just a moment..."',
  )
  assert.equal(
    verificationPageReason('Article', '环境异常 当前环境异常，完成验证后即可继续访问。'),
    'Verification page marker: "完成验证后即可继续访问"',
  )
  assert.equal(verificationPageReason('Normal title', 'A normal article body.'), undefined)
})

test('minTextChars must not exceed maxTextChars', async () => {
  const ctx = new Context()
  try {
    await assert.rejects(
      async () => {
        await ctx.plugin(WebRuntime, {})
        await ctx.plugin(CrawlService, { minTextChars: 5_000, maxTextChars: 1_000 })
        void ctx.crawl
      },
      (error) => error.code === 'CRAWL_INVALID_CONFIG' && /minTextChars/.test(error.message),
    )
  } finally {
    await ctx.fiber.dispose()
  }
})
