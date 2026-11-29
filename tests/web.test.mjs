/**
 * Behavior tests for the web seam: provider selection and truncation, the HTTP
 * fetch provider against a local server, and DeepSeek response mapping.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'

import WebRuntime from '../lib/core/web/index.js'
import * as webFetchHttp from '../lib/plugins/providers/web-fetch-http/index.js'
import { DeepseekSearchProvider, mapSearchResponse } from '../lib/plugins/websearch/deepseek/index.js'

async function startServer(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    server,
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}

function fakeSearchProvider(id, sources, available = true) {
  return {
    id,
    available: () => available,
    async search() {
      return { sources, truncated: false }
    },
  }
}

test('the HTTP fetch provider reads text, classifies HTML, and follows redirects', async () => {
  const local = await startServer((request, response) => {
    switch (request.url) {
      case '/text':
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('hello text')
        break
      case '/html':
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end('<h1>hi</h1>')
        break
      case '/redirect':
        response.writeHead(302, { location: '/text' })
        response.end()
        break
      case '/loop':
        response.writeHead(302, { location: '/loop' })
        response.end()
        break
      case '/big':
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('x'.repeat(500))
        break
      default:
        response.writeHead(404)
        response.end('nope')
    }
  })

  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { fetchProvider: 'http' })
    await ctx.plugin(webFetchHttp, { maxBodyChars: 50, maxRedirects: 1, timeoutMs: 5000 })

    const text = await ctx.web.fetch({ url: `${local.base}/text` })
    assert.equal(text.statusCode, 200)
    assert.deepEqual(text.body, { kind: 'text', content: 'hello text' })
    assert.equal(text.truncated, false)

    const html = await ctx.web.fetch({ url: `${local.base}/html` })
    assert.equal(html.body.kind, 'html')

    const redirected = await ctx.web.fetch({ url: `${local.base}/redirect` })
    assert.equal(redirected.url, `${local.base}/text`)
    assert.equal(redirected.body.content, 'hello text')

    const big = await ctx.web.fetch({ url: `${local.base}/big` })
    assert.equal(big.truncated, true)
    assert.equal(big.body.content.length, 50)

    const missing = await ctx.web.fetch({ url: `${local.base}/missing` })
    assert.equal(missing.statusCode, 404)
    assert.equal(missing.body.content, 'nope')

    await assert.rejects(
      ctx.web.fetch({ url: `${local.base}/loop` }),
      (error) => error.code === 'WEB_TOO_MANY_REDIRECTS',
    )
  } finally {
    await ctx.fiber.dispose()
    await local.close()
  }
})

test('the web seam truncates provider results to maxResults', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProvider: 'fake' })
    ctx.web.registerSearchProvider(fakeSearchProvider('fake', [
      { url: 'https://a.example', title: 'A' },
      { url: 'https://b.example', title: 'B' },
    ]))

    const capped = await ctx.web.search({ query: 'cordis', maxResults: 1 })
    assert.equal(capped.sources.length, 1)
    assert.equal(capped.truncated, true)

    const full = await ctx.web.search({ query: 'cordis' })
    assert.equal(full.sources.length, 2)
    assert.equal(full.truncated, false)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('runtime selection lists and switches registered providers', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, {})
    ctx.web.registerSearchProvider(fakeSearchProvider('one', [{ url: 'https://one.example' }]))
    ctx.web.registerSearchProvider(fakeSearchProvider('two', [{ url: 'https://two.example' }]))
    ctx.web.registerSearchProvider(fakeSearchProvider('off', [], false))

    assert.deepEqual(ctx.web.listSearchProviders(), [
      { id: 'one', selected: false, available: true },
      { id: 'two', selected: false, available: true },
      { id: 'off', selected: false, available: false },
    ])
    await assert.rejects(
      ctx.web.search({ query: 'cordis' }),
      (error) => error.code === 'WEB_AMBIGUOUS_PROVIDER',
    )

    ctx.web.selectSearchProvider('two')
    assert.deepEqual(ctx.web.listSearchProviders().map((entry) => [entry.id, entry.selected]), [
      ['one', false],
      ['two', true],
      ['off', false],
    ])
    const result = await ctx.web.search({ query: 'cordis' })
    assert.deepEqual(result.sources, [{ url: 'https://two.example' }])

    assert.throws(
      () => ctx.web.selectSearchProvider('missing'),
      (error) => error.code === 'WEB_PROVIDER_NOT_FOUND',
    )
    assert.throws(
      () => ctx.web.selectSearchProvider('off'),
      (error) => error.code === 'WEB_PROVIDER_UNAVAILABLE',
    )
    assert.throws(
      () => ctx.web.selectSearchProvider('  '),
      (error) => error.code === 'WEB_INVALID_PROVIDER',
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('provider selection fails loud without or with too many usable providers', async () => {
  const empty = new Context()
  try {
    await empty.plugin(WebRuntime, {})
    await assert.rejects(
      empty.web.search({ query: 'cordis' }),
      (error) => error.code === 'WEB_NO_PROVIDER',
    )
  } finally {
    await empty.fiber.dispose()
  }

  const ambiguous = new Context()
  try {
    await ambiguous.plugin(WebRuntime, {})
    ambiguous.web.registerSearchProvider(fakeSearchProvider('one', []))
    ambiguous.web.registerSearchProvider(fakeSearchProvider('two', []))
    await assert.rejects(
      ambiguous.web.search({ query: 'cordis' }),
      (error) => error.code === 'WEB_AMBIGUOUS_PROVIDER',
    )
  } finally {
    await ambiguous.fiber.dispose()
  }
})

test('DeepSeek responses map to deduped, snippet-joined sources', () => {
  const result = mapSearchResponse({
    content: [
      {
        type: 'web_search_tool_result',
        content: [
          { type: 'web_search_result', url: 'https://a.example', title: 'A' },
          { type: 'web_search_result', url: 'https://a.example', title: 'A duplicate' },
          { type: 'web_search_result', url: 'https://b.example' },
        ],
      },
      {
        type: 'text',
        text: 'Generated prose is discarded.',
        citations: [
          { url: 'https://a.example', cited_text: 'A cited snippet' },
          { url: 'https://b.example', cited_text: 'B cited snippet' },
        ],
      },
    ],
  })

  assert.deepEqual(result.sources, [
    { url: 'https://a.example', title: 'A', snippet: 'A cited snippet' },
    { url: 'https://b.example', snippet: 'B cited snippet' },
  ])
  assert.equal(result.truncated, false)
})

test('DeepSeek responses without results fail with a stable code', () => {
  assert.throws(
    () => mapSearchResponse({ content: [] }),
    (error) => error.code === 'WEB_SEARCH_NO_RESULTS',
  )
})

test('DeepSeek provider availability tracks the credential', () => {
  const missing = new DeepseekSearchProvider({ apiKey: '', baseURL: 'https://x', model: 'm', maxUses: 1 })
  const present = new DeepseekSearchProvider({ apiKey: 'key', baseURL: 'https://x', model: 'm', maxUses: 1 })
  assert.equal(missing.available(), false)
  assert.equal(present.available(), true)
})
