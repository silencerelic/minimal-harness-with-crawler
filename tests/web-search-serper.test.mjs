import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { mountTree } from '../lib/app/mount.js'
import { resolvePreset } from '../lib/app/presets.js'
import WebRuntime from '../lib/core/web/index.js'
import * as serper from '#plugin/web-search-serper'

const baseURL = 'https://mock.example/serper/'

test('Serper presets mount with their documented credentials and select Serper and HTTP', async (t) => {
  const keys = ['SERPER_API_KEY', 'DEEPSEEK_API_KEY', 'TAVILY_API_KEY']
  const original = keys.map((key) => process.env[key])
  t.after(() => {
    keys.forEach((key, index) => {
      if (original[index] === undefined) delete process.env[key]
      else process.env[key] = original[index]
    })
  })
  process.env.SERPER_API_KEY = 'test-serper'
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.TAVILY_API_KEY

  for (const preset of ['crawl.serper', 'chat.serper']) {
    if (preset === 'chat.serper') process.env.DEEPSEEK_API_KEY = 'test-deepseek'
    const ctx = new Context()
    try {
      await mountTree(ctx, await resolvePreset(preset))
      ctx.web.validate()
      assert.deepEqual(ctx.web.searchSelection().ids, ['serper'])
      assert.deepEqual(ctx.web.fetchSelection().ids, ['http'])
      assert.equal(Boolean(ctx.agents), preset === 'chat.serper')
    } finally {
      await ctx.fiber.dispose()
    }
  }
})

test('Serper posts a bounded query and maps ranked, deduplicated sources', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    organic: [
      { title: 'First', link: 'https://example.com/a?utm_source=search#top', snippet: 'A result' },
      { title: 'Duplicate', link: 'https://example.com/a' },
      { link: 'javascript:alert(1)' },
      { title: 42, link: 'https://example.com/b' },
      { title: 'Third', link: 'https://example.com/c' },
    ],
  }))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(WebRuntime, { searchProvider: 'test-serper' })
  const fiber = await ctx.plugin(serper, { id: 'test-serper', apiKey: 'test-key', baseURL, maxResults: 2 })

  assert.deepEqual(await ctx.web.search({ query: 'Cordis 插件' }), {
    sources: [
      { title: 'First', url: 'https://example.com/a', snippet: 'A result' },
      { url: 'https://example.com/b' },
    ],
    truncated: true,
  })
  const [endpoint, init] = fetch.mock.calls[0].arguments
  assert.equal(endpoint, 'https://mock.example/serper/search')
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error')
  assert.equal(init.headers['x-api-key'], 'test-key')
  assert.equal(init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(init.body), { q: 'Cordis 插件', num: 2 })

  const bounded = await ctx.web.search({ query: 'cordis', maxResults: 1 })
  assert.equal(bounded.sources.length, 1)
  assert.equal(bounded.truncated, true)
  assert.equal(JSON.parse(fetch.mock.calls[1].arguments[1].body).num, 1)
  await fiber.dispose()
  assert.deepEqual(ctx.web.listSearchProviders(), [])
})

test('Serper reports transport, HTTP, wire format, and empty result failures', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => {})
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(WebRuntime, { searchProvider: 'serper' })
  await ctx.plugin(serper, { apiKey: 'test-key', baseURL })

  const failures = [
    [() => { throw new TypeError('network error') }, 'WEB_SEARCH_FAILED'],
    [() => new Response('test-key', { status: 403 }), 'WEB_SEARCH_HTTP_ERROR'],
    [() => new Response('invalid JSON'), 'WEB_SEARCH_BAD_RESPONSE'],
    [() => Response.json({ organic: 'invalid' }), 'WEB_SEARCH_BAD_RESPONSE'],
    [() => Response.json({ organic: [] }), 'WEB_SEARCH_NO_RESULTS'],
  ]
  for (const [respond, code] of failures) {
    fetch.mock.mockImplementation(respond)
    await assert.rejects(ctx.web.search({ query: 'cordis' }), (error) => {
      assert.equal(error.code, code)
      assert.doesNotMatch(error.message, /test-key/)
      return true
    })
  }

  fetch.mock.mockImplementation((_, { signal }) => signal.throwIfAborted())
  const reason = new Error('cancelled search')
  await assert.rejects(ctx.web.search({ query: 'cordis' }, AbortSignal.abort(reason)), (error) => error === reason)
})

test('Serper rejects invalid config and missing credentials at activation', () => {
  const ctx = new Context()
  for (const config of [
    { id: 'one,two' },
    { apiKeyEnv: ' ' },
    { baseURL: 'ftp://example.com' },
    { baseURL: 'https://example.com/?' },
    { baseURL: 'https://user:pass@example.com' },
    { maxResults: 0 },
    { maxResults: 101 },
  ]) {
    assert.throws(() => serper.apply(ctx, { apiKey: 'test-key', ...config }), { code: 'WEB_SEARCH_INVALID_CONFIG' })
  }
  const apiKeyEnv = 'ACD_TEST_SERPER_UNSET_KEY'
  assert.throws(
    () => serper.apply(ctx, { apiKeyEnv }),
    { code: 'WEB_CREDENTIAL_MISSING', message: /ACD_TEST_SERPER_UNSET_KEY/ },
  )
})
