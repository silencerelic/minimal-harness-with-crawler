/**
 * Offline tests for the Brave search provider: request shaping, response
 * mapping, credential/config failure, and HTTP error codes. A local server
 * stands in for the Brave API.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'

import WebRuntime from '../lib/core/web/index.js'
import * as webSearchBrave from '../lib/plugins/websearch/brave/index.js'
import { BraveSearchProvider, mapSearchResponse } from '../lib/plugins/websearch/brave/index.js'

async function startServer(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}

const RESULTS = {
  web: {
    results: [
      { url: 'https://a.example', title: 'A', description: 'Alpha snippet' },
      { url: 'https://a.example', title: 'A duplicate', description: 'ignored' },
      { url: 'https://b.example', title: 'B' },
    ],
  },
}

test('the Brave provider queries /web/search and maps results', async () => {
  const requests = []
  const local = await startServer((request, response) => {
    requests.push({ url: new URL(request.url, 'http://localhost'), headers: request.headers })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(RESULTS))
  })

  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProvider: 'brave' })
    await ctx.plugin(webSearchBrave, {
      apiKey: 'brave-key',
      baseURL: local.base,
      count: 5,
      safesearch: 'strict',
    })

    const result = await ctx.web.search({ query: 'cordis agents', maxResults: 2 })
    assert.deepEqual(result.sources, [
      { url: 'https://a.example', title: 'A', snippet: 'Alpha snippet' },
      { url: 'https://b.example', title: 'B' },
    ])
    assert.equal(result.truncated, false)

    assert.equal(requests.length, 1)
    assert.equal(requests[0].url.pathname, '/web/search')
    assert.equal(requests[0].url.searchParams.get('q'), 'cordis agents')
    assert.equal(requests[0].url.searchParams.get('count'), '2')
    assert.equal(requests[0].url.searchParams.get('safesearch'), 'strict')
    assert.equal(requests[0].headers['x-subscription-token'], 'brave-key')

    const bounded = await ctx.web.search({ query: 'cordis', maxResults: 1 })
    assert.equal(requests[1].url.searchParams.get('count'), '1')
    assert.equal(bounded.sources.length, 1)
    assert.equal(bounded.truncated, true)
  } finally {
    await ctx.fiber.dispose()
    await local.close()
  }
})

test('Brave responses map to deduped sources and reject empty payloads', () => {
  assert.deepEqual(mapSearchResponse(RESULTS).sources, [
    { url: 'https://a.example', title: 'A', snippet: 'Alpha snippet' },
    { url: 'https://b.example', title: 'B' },
  ])

  assert.throws(
    () => mapSearchResponse({ web: { results: [] } }),
    (error) => error.code === 'WEB_SEARCH_NO_RESULTS',
  )
  assert.throws(
    () => mapSearchResponse({}),
    (error) => error.code === 'WEB_SEARCH_NO_RESULTS',
  )
})

test('the Brave provider surfaces HTTP and parse failures with stable codes', async () => {
  const local = await startServer((request, response) => {
    if (request.url.startsWith('/web/search')) {
      response.writeHead(429, { 'content-type': 'text/plain' })
      response.end('rate limited')
    }
  })

  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProvider: 'brave' })
    await ctx.plugin(webSearchBrave, { apiKey: 'brave-key', baseURL: local.base })
    await assert.rejects(
      ctx.web.search({ query: 'cordis' }),
      (error) => error.code === 'WEB_SEARCH_HTTP_ERROR' && /429/.test(error.message),
    )
  } finally {
    await ctx.fiber.dispose()
    await local.close()
  }

  const malformed = await startServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('not json')
  })
  const second = new Context()
  try {
    await second.plugin(WebRuntime, { searchProvider: 'brave' })
    await second.plugin(webSearchBrave, { apiKey: 'brave-key', baseURL: malformed.base })
    await assert.rejects(
      second.web.search({ query: 'cordis' }),
      (error) => error.code === 'WEB_SEARCH_BAD_RESPONSE',
    )
  } finally {
    await second.fiber.dispose()
    await malformed.close()
  }
})

test('missing credentials and invalid config fail at plugin activation', () => {
  assert.throws(
    () => webSearchBrave.apply(new Context(), { apiKey: '   ' }),
    (error) => error.code === 'WEB_CREDENTIAL_MISSING',
  )
  assert.throws(
    () => webSearchBrave.apply(new Context(), { apiKey: 'key', count: 0 }),
    (error) => error.code === 'WEB_SEARCH_INVALID_CONFIG',
  )
  assert.throws(
    () => webSearchBrave.apply(new Context(), { apiKey: 'key', count: 21 }),
    (error) => error.code === 'WEB_SEARCH_INVALID_CONFIG',
  )
  assert.throws(
    () => webSearchBrave.apply(new Context(), { apiKey: 'key', safesearch: 'lax' }),
    (error) => error.code === 'WEB_SEARCH_INVALID_CONFIG',
  )
})

test('Brave provider availability tracks the credential', () => {
  const base = { baseURL: 'https://x', count: 1, safesearch: 'moderate' }
  const missing = new BraveSearchProvider({ ...base, apiKey: '' })
  const present = new BraveSearchProvider({ ...base, apiKey: 'key' })
  assert.equal(missing.available(), false)
  assert.equal(present.available(), true)
})

test('Brave preserves page dates without assigning dates to undated counts', () => {
  const { sources } = mapSearchResponse({ web: { results: [
    { url: 'https://one.example', page_age: '2025-01-02T04:00:00Z', age: 'last week' },
    { url: 'https://two.example', age: '3 days ago' },
    { url: 'https://three.example', age: 30 },
  ] } })
  assert.deepEqual(sources.map(item => item.dateLabel), ['2025-01-02T04:00:00Z', '3 days ago', undefined])
})
