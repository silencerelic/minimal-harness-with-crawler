/**
 * Offline tests for multi-backend search fusion: RRF/merge ordering, URL
 * dedupe, provenance, partial failure, timeouts, cancellation, concurrency,
 * config validation, and the model-facing `web_search` rendering.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'

import WebRuntime, { fuseSearchResults } from '../lib/core/web/index.js'
import { HarnessError } from '../lib/core/error/index.js'
import ToolsService from '../lib/core/tools/index.js'
import SystemPrompt from '../lib/core/system-prompt/index.js'
import * as toolWeb from '../lib/plugins/tools/web/index.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function fakeSearch(id, sources, options = {}) {
  return {
    id,
    available: () => options.available ?? true,
    async search(request, signal) {
      options.calls?.push({ id, request })
      if (options.hang === true) {
        await new Promise((resolve, reject) => {
          if (signal?.aborted === true) return reject(new Error('aborted'))
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      if (options.delayMs !== undefined) await delay(options.delayMs)
      if (options.fail !== undefined) throw options.fail
      return {
        sources: typeof sources === 'function' ? sources(request) : sources,
        truncated: options.truncated ?? false,
      }
    },
  }
}

function sourceResult(id, sources) {
  return { id, sources }
}

test('RRF promotes sources found by multiple backends and merges metadata', () => {
  const result = fuseSearchResults([
    sourceResult('alpha', [
      { url: 'https://a.example/1?utm_source=x', title: 'A from alpha', snippet: 'alpha snippet' },
      { url: 'https://b.example/2', title: 'B from alpha' },
    ]),
    sourceResult('beta', [
      { url: 'https://b.example/2#frag', title: 'B from beta', snippet: 'beta snippet' },
      { url: 'https://c.example/3', title: 'C from beta' },
    ]),
  ], { strategy: 'rrf', rrfK: 60 })

  assert.deepEqual(result.sources.map((source) => source.url), [
    'https://b.example/2',
    'https://a.example/1',
    'https://c.example/3',
  ])
  const shared = result.sources[0]
  assert.equal(shared.title, 'B from beta')
  assert.equal(shared.snippet, 'beta snippet')
  assert.deepEqual(shared.foundBy, ['alpha', 'beta'])
  assert.deepEqual(result.sources[1].foundBy, ['alpha'])
  assert.deepEqual(result.sources[2].foundBy, ['beta'])
  assert.equal(result.truncated, false)
})

test('merge interleaves by rank and dedupes across backends', () => {
  const result = fuseSearchResults([
    sourceResult('alpha', [
      { url: 'https://one.example/', title: 'one' },
      { url: 'https://two.example/', title: 'two' },
    ]),
    sourceResult('beta', [
      { url: 'https://two.example/', title: 'two again' },
      { url: 'https://three.example/', title: 'three' },
    ]),
  ], { strategy: 'merge', rrfK: 60 })

  assert.deepEqual(result.sources.map((source) => source.url), [
    'https://one.example/',
    'https://two.example/',
    'https://three.example/',
  ])
  assert.deepEqual(result.sources[1].foundBy, ['alpha', 'beta'])
})

test('fusion caps results and skips unusable URLs', () => {
  const result = fuseSearchResults([
    sourceResult('alpha', [
      { url: 'https://one.example/' },
      { url: 'not a url' },
      { url: 'https://two.example/' },
    ]),
    sourceResult('beta', [
      { url: 'https://three.example/' },
    ]),
  ], { strategy: 'merge', rrfK: 60, maxResults: 2 })

  assert.deepEqual(result.sources.map((source) => source.url), [
    'https://one.example/',
    'https://three.example/',
  ])
  assert.equal(result.truncated, true)
})

test('the seam fuses two backends and reports provenance', async () => {
  const ctx = new Context()
  const calls = []
  try {
    await ctx.plugin(WebRuntime, {
      searchProviders: ['one', 'two'],
      searchStrategy: 'rrf',
      searchConcurrency: 2,
      searchCandidateLimit: 10,
    })
    ctx.web.registerSearchProvider(fakeSearch('one', [
      { url: 'https://shared.example/', title: 'shared one' },
      { url: 'https://one.example/', title: 'one' },
    ], { calls }))
    ctx.web.registerSearchProvider(fakeSearch('two', [
      { url: 'https://shared.example/', title: 'shared two' },
      { url: 'https://two.example/', title: 'two' },
    ], { calls }))

    const result = await ctx.web.search({ query: 'cordis', maxResults: 5 })
    assert.deepEqual(result.backends?.map((backend) => [backend.id, backend.ok]), [
      ['one', true],
      ['two', true],
    ])
    assert.equal(result.sources[0].url, 'https://shared.example/')
    assert.deepEqual(result.sources[0].foundBy, ['one', 'two'])
    assert.deepEqual(ctx.web.searchSelection(), {
      ids: ['one', 'two'],
      strategy: 'rrf',
    })
    assert.deepEqual(
      ctx.web.listSearchProviders().map((provider) => [provider.id, provider.selected]),
      [['one', true], ['two', true]],
    )
    assert.ok(calls.every((call) => call.request.maxResults === 10))
  } finally {
    await ctx.fiber.dispose()
  }
})

test('one failed backend yields a partial fused result', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProviders: ['ok', 'bad'] })
    ctx.web.registerSearchProvider(fakeSearch('ok', [{ url: 'https://ok.example/' }]))
    ctx.web.registerSearchProvider(fakeSearch('bad', [], {
      fail: new HarnessError('rate limited', 'WEB_SEARCH_HTTP_ERROR'),
    }))

    const result = await ctx.web.search({ query: 'cordis' })
    assert.deepEqual(result.sources.map((source) => source.url), ['https://ok.example/'])
    assert.equal(result.backends?.length, 2)
    assert.deepEqual(result.backends?.[1], {
      id: 'bad',
      ok: false,
      sourceCount: 0,
      truncated: false,
      errorCode: 'WEB_SEARCH_HTTP_ERROR',
      error: 'rate limited',
    })
  } finally {
    await ctx.fiber.dispose()
  }
})

test('all backends failing produces a stable aggregate error', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProviders: ['one', 'two'] })
    ctx.web.registerSearchProvider(fakeSearch('one', [], { fail: new Error('one down') }))
    ctx.web.registerSearchProvider(fakeSearch('two', [], { fail: new Error('two down') }))

    await assert.rejects(
      ctx.web.search({ query: 'cordis' }),
      (error) => error.code === 'WEB_SEARCH_ALL_FAILED' && /one down/.test(error.message),
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('all backends returning no results keeps the no-results code', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProviders: ['one', 'two'] })
    const noResults = () => new HarnessError('none', 'WEB_SEARCH_NO_RESULTS')
    ctx.web.registerSearchProvider(fakeSearch('one', [], { fail: noResults() }))
    ctx.web.registerSearchProvider(fakeSearch('two', [], { fail: noResults() }))

    await assert.rejects(
      ctx.web.search({ query: 'cordis' }),
      (error) => error.code === 'WEB_SEARCH_NO_RESULTS',
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a slow backend times out without failing the whole search', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, {
      searchProviders: ['fast', 'slow'],
      searchTimeoutMs: 50,
    })
    ctx.web.registerSearchProvider(fakeSearch('fast', [{ url: 'https://fast.example/' }]))
    ctx.web.registerSearchProvider(fakeSearch('slow', [], { hang: true }))

    const result = await ctx.web.search({ query: 'cordis' })
    assert.deepEqual(result.sources.map((source) => source.url), ['https://fast.example/'])
    assert.equal(result.backends?.[1].ok, false)
    assert.equal(result.backends?.[1].errorCode, 'WEB_SEARCH_TIMEOUT')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('caller cancellation propagates instead of becoming a partial result', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProviders: ['one', 'two'] })
    ctx.web.registerSearchProvider(fakeSearch('one', [], { hang: true }))
    ctx.web.registerSearchProvider(fakeSearch('two', [], { hang: true }))

    const controller = new AbortController()
    const pending = ctx.web.search({ query: 'cordis' }, controller.signal)
    controller.abort()
    await assert.rejects(pending, /aborted/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('searchConcurrency bounds in-flight backend calls', async () => {
  const ctx = new Context()
  const state = { active: 0, peak: 0 }
  const makeProvider = (id) => ({
    id,
    available: () => true,
    async search() {
      state.active++
      state.peak = Math.max(state.peak, state.active)
      await delay(15)
      state.active--
      return { sources: [{ url: `https://${id}.example` }], truncated: false }
    },
  })

  try {
    await ctx.plugin(WebRuntime, {
      searchProviders: ['a', 'b', 'c'],
      searchConcurrency: 2,
    })
    for (const id of ['a', 'b', 'c']) ctx.web.registerSearchProvider(makeProvider(id))
    const result = await ctx.web.search({ query: 'cordis' })
    assert.equal(result.sources.length, 3)
    assert.equal(state.peak, 2)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('runtime-selected fusion defaults to one worker per backend', async () => {
  const ctx = new Context()
  const state = { active: 0, peak: 0 }
  const makeProvider = (id) => ({
    id,
    available: () => true,
    async search() {
      state.active++
      state.peak = Math.max(state.peak, state.active)
      await delay(15)
      state.active--
      return { sources: [{ url: `https://${id}.example` }], truncated: false }
    },
  })

  try {
    await ctx.plugin(WebRuntime, {})
    for (const id of ['a', 'b', 'c']) ctx.web.registerSearchProvider(makeProvider(id))
    ctx.web.selectSearchProviders(['a', 'b', 'c'])
    const result = await ctx.web.search({ query: 'cordis' })
    assert.equal(result.sources.length, 3)
    assert.equal(state.peak, 3)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('invalid fusion configuration fails at activation', () => {
  const cases = [
    { searchProvider: 'one', searchProviders: ['two'] },
    { searchProviders: ['one', 'one'] },
    { searchProviders: ['  '] },
    { searchStrategy: 'weighted' },
    { searchRrfK: 0 },
    { searchConcurrency: 0 },
    { searchTimeoutMs: -1 },
    { searchCandidateLimit: 1.5 },
    { searchProvider: '  ' },
    { fetchProvider: '  ' },
    { fetchProvider: 'one', fetchProviders: ['two'] },
    { fetchProviders: ['one', 'one'] },
    { fetchProviders: ['  '] },
  ]
  for (const config of cases) {
    assert.throws(
      () => new WebRuntime(new Context(), config),
      (error) => error.code === 'WEB_INVALID_CONFIG',
      JSON.stringify(config),
    )
  }
})

test('validate fails loud for a configured id that is not registered', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProvider: 'missing' })
    assert.throws(
      () => ctx.web.validate(),
      (error) => error.code === 'WEB_PROVIDER_NOT_FOUND',
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('web_search renders shared provenance and partial failures', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(ToolsService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(WebRuntime, { searchProviders: ['one', 'two', 'bad'] })
    await ctx.plugin(toolWeb, { search: true, fetch: false })
    ctx.web.registerSearchProvider(fakeSearch('one', [
      { url: 'https://shared.example/', title: 'Shared' },
    ]))
    ctx.web.registerSearchProvider(fakeSearch('two', [
      { url: 'https://shared.example/', title: 'Shared' },
    ]))
    ctx.web.registerSearchProvider(fakeSearch('bad', [], {
      fail: new HarnessError('upstream 503', 'WEB_SEARCH_HTTP_ERROR'),
    }))

    const [result] = await ctx.tools.execute(
      [{ id: 'call-1', name: 'web_search', args: { queries: ['cordis'] } }],
      { agent: { id: 'agent-1', sessionId: 'session-1' } },
    )
    assert.equal(result.isError, false)
    const text = result.content[0].text
    assert.match(text, /via one \+ two/)
    assert.match(text, /partial: 1\/3 search backends failed: bad WEB_SEARCH_HTTP_ERROR: upstream 503/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('batch excerpt references preserve dated changes and reset for each search', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(ToolsService)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(WebRuntime, { searchProvider: 'fixture' })
  await ctx.plugin(toolWeb, { searchDedupeSnippets: true, fetch: false })
  const snippet = 'The audited closing total for the same account on May 1 was 37.'
  ctx.web.registerSearchProvider(fakeSearch('fixture', ({ query }) => [
    { url: 'https://example.org/a', snippet: query === 'later' ? snippet.replace('37', '39') : snippet },
    { url: 'https://example.org/b', snippet },
  ]))
  const run = async (queries) => {
    const [result] = await ctx.tools.execute([{ id: 'q', name: 'web_search', args: { queries } }], { agent: {} })
    return result.content[0].text
  }
  const text = await run(['initial', 'repeat', 'later'])
  assert.equal(text.split(snippet).length - 1, 2)
  assert.equal(text.split('same excerpt as query 1').length - 1, 3)
  assert.match(text, /was 39/)
  assert.ok((await run(['initial'])).includes(snippet))
})

test('historical count guidance is scoped to the question and computes calendar boundaries', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(ToolsService)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(WebRuntime, {})
  await ctx.plugin(toolWeb, { fetch: false })
  const prompt = question => ctx.systemPrompt.assemble({ question })
  const leap = prompt('截止到 2024 年 2 月 29 日，共计多少人？')
  assert.match(leap, /2024-02-29 .next day 2024-03-01/)
  assert.match(leap, /Dated snapshots and complete records of intervening changes/)
  assert.match(leap, /Missing coverage/)
  assert.match(prompt('How many as of 2025-12-31?'), /next day 2026-01-01/)
  assert.doesNotMatch(prompt('截至2025年2月29日总数是多少？'), /Requested calendar dates:/)
  assert.doesNotMatch(prompt('How many books by this author?'), /records of intervening changes/)
  assert.doesNotMatch(prompt('请查找此人的学历'), /records of intervening changes/)
})

test('identical search excerpts keep both date labels while sharing the URL and text', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(ToolsService)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(WebRuntime, { searchProviders: ['first', 'second'] })
  await ctx.plugin(toolWeb, { fetch: false })
  const source = { url: 'https://example.org/a', snippet: 'Reported total 72' }
  ctx.web.registerSearchProvider(fakeSearch('first', [{ ...source, dateLabel: 'Feb 1' }]))
  ctx.web.registerSearchProvider(fakeSearch('second', [{ ...source, dateLabel: '2 days ago' }]))
  const [result] = await ctx.tools.execute([{ id: 's', name: 'web_search', args: { queries: ['report'] } }], { agent: {} })
  const text = result.content[0].text
  assert.match(text, /first date label: Feb 1 .*second date label: 2 days ago/)
  assert.equal(text.split(source.snippet).length, 2)
  assert.equal(text.split(source.url).length, 2)
})

test('a deadline during a later query preserves dated evidence already retrieved', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(ToolsService)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(WebRuntime, { searchProvider: 'fixture' })
  await ctx.plugin(toolWeb, { fetch: false })
  const controller = new AbortController()
  const calls = []
  ctx.web.registerSearchProvider(fakeSearch('fixture', ({ query }) => {
    calls.push(query)
    if (query === 'timeline') {
      controller.abort()
      controller.signal.throwIfAborted()
    }
    return [{ url: 'https://example.org/count', dateLabel: 'May 1', snippet: 'Closing count 37' }]
  }))
  const [result] = await ctx.tools.execute(
    [{ id: 'q', name: 'web_search', args: { queries: ['snapshot', 'timeline', 'later'] } }],
    { agent: {}, signal: controller.signal },
  )
  assert.deepEqual(calls, ['snapshot', 'timeline'])
  assert.equal(result.isError, false)
  assert.match(result.content[0].text, /fetchedAt .*Z.*example.org\/count.*date label: May 1.*Closing count 37.*incomplete: cancelled/s)
})
