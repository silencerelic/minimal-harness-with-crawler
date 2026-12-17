/**
 * Behavior tests for the web seam: provider selection and truncation, the HTTP
 * fetch provider against a local server, and DeepSeek response mapping.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'

import WebRuntime from '../lib/core/web/index.js'
import { HarnessError } from '../lib/core/error/index.js'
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

function fakeFetchProvider(id, fetch) {
  return { id, available: () => true, fetch }
}

function okFetch(id) {
  return fakeFetchProvider(id, async (request) => ({
    url: request.url,
    statusCode: 200,
    body: { kind: 'text', content: id },
    truncated: false,
  }))
}

test('a fetch fallback chain tries providers in order and records provenance', async () => {
  const ctx = new Context()
  const calls = []
  try {
    await ctx.plugin(WebRuntime, { fetchProviders: ['firecrawl', 'http'] })
    ctx.web.registerFetchProvider(fakeFetchProvider('firecrawl', async () => {
      calls.push('firecrawl')
      throw new HarnessError(
        'Firecrawl scrape returned HTTP 402: credit exhausted',
        'WEB_FETCH_HTTP_ERROR',
      )
    }))
    ctx.web.registerFetchProvider(fakeFetchProvider('http', async (request) => {
      calls.push('http')
      return {
        url: request.url,
        statusCode: 200,
        body: { kind: 'html', content: '<p>fallback body</p>' },
        truncated: false,
      }
    }))

    const result = await ctx.web.fetch({ url: 'https://example.com/page' })
    assert.equal(result.body.content, '<p>fallback body</p>')
    assert.equal(result.fetchedBy, 'http')
    assert.deepEqual(result.backends, [
      {
        id: 'firecrawl',
        ok: false,
        errorCode: 'WEB_FETCH_HTTP_ERROR',
        error: 'Firecrawl scrape returned HTTP 402: credit exhausted',
      },
      { id: 'http', ok: true },
    ])
    assert.deepEqual(calls, ['firecrawl', 'http'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a successful primary fetch never calls the fallback', async () => {
  const ctx = new Context()
  let backupCalls = 0
  try {
    await ctx.plugin(WebRuntime, { fetchProviders: ['primary', 'backup'] })
    ctx.web.registerFetchProvider(okFetch('primary'))
    ctx.web.registerFetchProvider(fakeFetchProvider('backup', async (request) => {
      backupCalls++
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: 'backup' }, truncated: false }
    }))

    const result = await ctx.web.fetch({ url: 'https://example.com/page' })
    assert.equal(result.body.content, 'primary')
    assert.equal(result.fetchedBy, 'primary')
    assert.deepEqual(result.backends, [{ id: 'primary', ok: true }])
    assert.equal(backupCalls, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a fetch chain reports one stable error when every provider fails', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { fetchProviders: ['one', 'two'] })
    ctx.web.registerFetchProvider(fakeFetchProvider('one', async () => {
      throw new HarnessError('one failed', 'WEB_FETCH_FAILED')
    }))
    ctx.web.registerFetchProvider(fakeFetchProvider('two', async () => {
      throw new HarnessError('two failed', 'WEB_FETCH_BAD_RESPONSE')
    }))

    await assert.rejects(
      ctx.web.fetch({ url: 'https://example.com/page' }),
      (error) => error.code === 'WEB_FETCH_ALL_FAILED'
        && /one: WEB_FETCH_FAILED; two: WEB_FETCH_BAD_RESPONSE/.test(error.message),
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('caller cancellation and invalid URLs never advance the fetch chain', async () => {
  const cancellation = new Context()
  const controller = new AbortController()
  let cancelledBackupCalls = 0
  try {
    await cancellation.plugin(WebRuntime, { fetchProviders: ['primary', 'backup'] })
    cancellation.web.registerFetchProvider(fakeFetchProvider('primary', async () => {
      controller.abort()
      throw new Error('aborted by caller')
    }))
    cancellation.web.registerFetchProvider(fakeFetchProvider('backup', async (request) => {
      cancelledBackupCalls++
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: 'x' }, truncated: false }
    }))

    await assert.rejects(
      cancellation.web.fetch({ url: 'https://example.com/page' }, controller.signal),
      /aborted by caller/,
    )
    assert.equal(cancelledBackupCalls, 0)
  } finally {
    await cancellation.fiber.dispose()
  }

  const invalid = new Context()
  let invalidBackupCalls = 0
  try {
    await invalid.plugin(WebRuntime, { fetchProviders: ['primary', 'backup'] })
    invalid.web.registerFetchProvider(fakeFetchProvider('primary', async () => {
      throw new HarnessError('Invalid URL: nope', 'WEB_INVALID_URL')
    }))
    invalid.web.registerFetchProvider(fakeFetchProvider('backup', async (request) => {
      invalidBackupCalls++
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: 'x' }, truncated: false }
    }))

    await assert.rejects(
      invalid.web.fetch({ url: 'nope' }),
      (error) => error.code === 'WEB_INVALID_URL',
    )
    assert.equal(invalidBackupCalls, 0)
  } finally {
    await invalid.fiber.dispose()
  }
})

test('the HTTP fetch provider reads text, classifies HTML, and follows redirects', async () => {
  const local = await startServer((request, response) => {
    switch (request.url) {
      case '/text':
        response.writeHead(200, { 'content-type': 'text/plain',
          'last-modified': 'Thu, 01 Feb 2024 00:00:00 GMT', 'memento-datetime': 'Fri, 02 Feb 2024 00:00:00 GMT' })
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
    assert.equal(text.updatedAt, 'Thu, 01 Feb 2024 00:00:00 GMT')
    assert.equal(text.archivedAt, 'Fri, 02 Feb 2024 00:00:00 GMT')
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
          { type: 'web_search_result', url: 'https://a.example', title: 'A', page_age: '2025-03-01' },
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
    { url: 'https://a.example', title: 'A', snippet: 'A cited snippet', dateLabel: '2025-03-01' },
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

test('web_fetch suggests a different source after repeated failures without blocking later requests', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(WebRuntime, { fetchProvider: 'fixture' })
  for (const key of ['#core/session', '#core/tools', '#core/system-prompt']) {
    await ctx.plugin((await import(key)).default, {})
  }
  await ctx.plugin(await import('#plugin/tool-web'), { fetchFailureHintAfter: 2 })
  let requests = 0
  ctx.web.registerFetchProvider(fakeFetchProvider('fixture', async ({ url }) => {
    requests++
    if (url.endsWith('/timeout')) throw new HarnessError('timeout', 'WEB_FETCH_HTTP_ERROR')
    return { url, statusCode: url.endsWith('/ok') ? 200 : 403, body: { kind: 'text', content: 'body' }, truncated: false }
  }))
  const agent = { sessionId: ctx.sessions.create() }
  const fetchPage = async (path) => {
    const [result] = await ctx.tools.execute(
      [{ id: 'f', name: 'web_fetch', args: { url: 'https://' + path } }], { agent })
    return result.content[0].text
  }
  assert.equal(await fetchPage('example.org/timeout'), 'timeout')
  assert.equal(await fetchPage('other.org/timeout'), 'timeout')
  assert.match(await fetchPage('example.org/blocked'), /HTTP 403.*Switch to an independent source/s)
  assert.match(await fetchPage('example.org/timeout'), /timeout.*Switch to an independent source/s)
  assert.match(await fetchPage('example.org/ok'), /HTTP 200/)
  assert.equal(await fetchPage('example.org/timeout'), 'timeout')
  ctx.sessions.append(agent.sessionId, { type: 'turn/end', turnId: 'turn' })
  assert.equal(await fetchPage('example.org/timeout'), 'timeout')
  assert.equal(requests, 7)
})
