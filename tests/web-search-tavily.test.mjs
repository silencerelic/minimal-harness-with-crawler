/**
 * Offline tests for the Tavily search provider: request shaping, response
 * mapping, truncation, config validation, and stable error codes. A local
 * server stands in for the Tavily API.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'

import WebRuntime from '../lib/core/web/index.js'
import * as webSearchTavily from '../lib/plugins/websearch/tavily/index.js'
import {
  TavilySearchProvider,
  mapSearchResponse,
} from '../lib/plugins/websearch/tavily/index.js'

async function startServer(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}

test('the Tavily provider posts /search and maps ranked results', async () => {
  const requests = []
  const local = await startServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      requests.push({
        url: new URL(request.url, 'http://localhost'),
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        query: 'cordis',
        response_time: 0.4,
        results: [
          { title: 'A', url: 'https://a.example', content: 'Alpha snippet', score: 0.9 },
          { title: 'A duplicate', url: 'https://a.example', content: 'duplicate' },
          { title: '', url: 'https://b.example', content: 'Bravo snippet', score: 0.7 },
          { title: 'No URL', content: 'ignored' },
        ],
      }))
    })
  })

  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProvider: 'tavily' })
    await ctx.plugin(webSearchTavily, {
      apiKey: 'tvly-test',
      baseURL: local.base,
      searchDepth: 'advanced',
      maxResults: 5,
    })

    const full = await ctx.web.search({ query: 'cordis' })
    assert.deepEqual(full.sources, [
      { url: 'https://a.example', title: 'A', snippet: 'Alpha snippet' },
      { url: 'https://b.example', snippet: 'Bravo snippet' },
    ])
    assert.equal(full.truncated, false)

    assert.equal(requests.length, 1)
    assert.equal(requests[0].url.pathname, '/search')
    assert.equal(requests[0].headers.authorization, 'Bearer tvly-test')
    assert.deepEqual(requests[0].body, {
      query: 'cordis',
      search_depth: 'advanced',
      max_results: 5,
    })

    const capped = await ctx.web.search({ query: 'cordis', maxResults: 1 })
    assert.equal(capped.sources.length, 1)
    assert.equal(capped.truncated, true)
    assert.equal(requests[1].body.max_results, 1)
  } finally {
    await ctx.fiber.dispose()
    await local.close()
  }
})

test('Tavily transport, HTTP, and JSON failures carry stable codes', async () => {
  const unauthorized = await startServer((request, response) => {
    request.resume()
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ detail: { error: 'Unauthorized' } }))
  })
  const first = new Context()
  try {
    await first.plugin(WebRuntime, { searchProvider: 'tavily' })
    await first.plugin(webSearchTavily, { apiKey: 'wrong', baseURL: unauthorized.base })
    await assert.rejects(
      first.web.search({ query: 'cordis' }),
      (error) => error.code === 'WEB_SEARCH_HTTP_ERROR' && /HTTP 401/.test(error.message),
    )
  } finally {
    await first.fiber.dispose()
    await unauthorized.close()
  }

  const malformed = await startServer((request, response) => {
    request.resume()
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('not-json')
  })
  const second = new Context()
  try {
    await second.plugin(WebRuntime, { searchProvider: 'tavily' })
    await second.plugin(webSearchTavily, { apiKey: 'tvly-test', baseURL: malformed.base })
    await assert.rejects(
      second.web.search({ query: 'cordis' }),
      (error) => error.code === 'WEB_SEARCH_BAD_RESPONSE',
    )
  } finally {
    await second.fiber.dispose()
    await malformed.close()
  }

  const closed = await startServer((request, response) => response.end())
  const deadBase = closed.base
  await closed.close()
  const third = new Context()
  try {
    await third.plugin(WebRuntime, { searchProvider: 'tavily' })
    await third.plugin(webSearchTavily, { apiKey: 'tvly-test', baseURL: deadBase })
    await assert.rejects(
      third.web.search({ query: 'cordis' }),
      (error) => error.code === 'WEB_SEARCH_FAILED',
    )
  } finally {
    await third.fiber.dispose()
  }

  assert.throws(
    () => mapSearchResponse({ results: [] }),
    (error) => error.code === 'WEB_SEARCH_NO_RESULTS',
  )
  assert.throws(
    () => mapSearchResponse({}),
    (error) => error.code === 'WEB_SEARCH_NO_RESULTS',
  )
})

test('Tavily config validation fails at activation', async () => {
  assert.throws(
    () => webSearchTavily.apply(new Context(), { apiKeyEnv: 'TAVILY_TEST_UNSET' }),
    (error) => error.code === 'WEB_CREDENTIAL_MISSING',
  )
  assert.throws(
    () => webSearchTavily.apply(new Context(), { apiKey: 'x', apiKeyEnv: '  ' }),
    (error) => error.code === 'WEB_SEARCH_INVALID_CONFIG',
  )
  assert.throws(
    () => webSearchTavily.apply(new Context(), { apiKey: 'x', baseURL: 'ftp://example.com' }),
    (error) => error.code === 'WEB_SEARCH_INVALID_CONFIG',
  )
  assert.throws(
    () => webSearchTavily.apply(new Context(), { apiKey: 'x', baseURL: 'https://example.com/?x=1' }),
    (error) => error.code === 'WEB_SEARCH_INVALID_CONFIG',
  )
  assert.throws(
    () => webSearchTavily.apply(new Context(), { apiKey: 'x', searchDepth: 'deep' }),
    (error) => error.code === 'WEB_SEARCH_INVALID_CONFIG',
  )
  assert.throws(
    () => webSearchTavily.apply(new Context(), { apiKey: 'x', maxResults: 21 }),
    (error) => error.code === 'WEB_SEARCH_INVALID_CONFIG',
  )

  const missing = new TavilySearchProvider({
    apiKey: '',
    baseURL: 'https://api.tavily.com',
    searchDepth: 'advanced',
    maxResults: 5,
  })
  const present = new TavilySearchProvider({
    apiKey: 'tvly-test',
    baseURL: 'https://api.tavily.com',
    searchDepth: 'advanced',
    maxResults: 5,
  })
  assert.equal(missing.available(), false)
  assert.equal(present.available(), true)
})
