/**
 * Offline tests for the Firecrawl fetch provider: request shaping, response
 * mapping, keyless access, config validation, and stable error codes. A local
 * server stands in for the Firecrawl API.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'

import WebRuntime from '../lib/core/web/index.js'
import * as webFetchFirecrawl from '../lib/plugins/providers/web-fetch-firecrawl/index.js'
import {
  FirecrawlFetchProvider,
  mapScrapeResponse,
} from '../lib/plugins/providers/web-fetch-firecrawl/index.js'

async function startServer(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}

test('the Firecrawl provider posts /scrape and maps HTML and metadata', async () => {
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
        success: true,
        data: {
          html: `<html><body><p>${'x'.repeat(80)}</p></body></html>`,
          metadata: { url: 'https://final.example/page', statusCode: 200 },
        },
      }))
    })
  })

  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { fetchProvider: 'firecrawl' })
    await ctx.plugin(webFetchFirecrawl, {
      apiKey: 'fc-test',
      baseURL: local.base,
      timeoutMs: 5_000,
      maxBodyChars: 50,
      onlyMainContent: true,
      waitForMs: 100,
      maxAgeMs: 0,
    })

    const result = await ctx.web.fetch({ url: 'https://example.com/a' })
    assert.equal(result.url, 'https://final.example/page')
    assert.equal(result.statusCode, 200)
    assert.equal(result.body.kind, 'html')
    assert.equal(result.body.content.length, 50)
    assert.equal(result.truncated, true)

    assert.equal(requests.length, 1)
    assert.equal(requests[0].url.pathname, '/scrape')
    assert.equal(requests[0].headers.authorization, 'Bearer fc-test')
    assert.deepEqual(requests[0].body, {
      url: 'https://example.com/a',
      formats: ['html'],
      onlyMainContent: true,
      waitFor: 100,
      maxAge: 0,
      timeout: 5_000,
    })
  } finally {
    await ctx.fiber.dispose()
    await local.close()
  }
})

test('markdown fallback, target status codes, and keyless access are handled', async () => {
  let authorization
  const local = await startServer((request, response) => {
    authorization = request.headers.authorization
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      success: true,
      data: {
        markdown: '# Title',
        metadata: { statusCode: 403 },
      },
    }))
  })

  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { fetchProvider: 'firecrawl' })
    await ctx.plugin(webFetchFirecrawl, { baseURL: local.base })

    const result = await ctx.web.fetch({ url: 'https://example.com/locked' })
    assert.equal(authorization, undefined)
    assert.equal(result.url, 'https://example.com/locked')
    assert.equal(result.statusCode, 403)
    assert.deepEqual(result.body, { kind: 'text', content: '# Title' })
    assert.equal(result.truncated, false)
  } finally {
    await ctx.fiber.dispose()
    await local.close()
  }

  const mapped = mapScrapeResponse({
    success: true,
    data: {
      rawHtml: '<p>raw</p>',
      metadata: { url: 'https://final.example/', statusCode: 304 },
    },
  }, 'https://requested.example/', 1_000)
  assert.equal(mapped.statusCode, 200)
  assert.equal(mapped.body.kind, 'html')
  assert.equal(mapped.url, 'https://final.example/')

  assert.throws(
    () => mapScrapeResponse({ success: true, data: { metadata: {} } }, 'https://x.example/', 100),
    (error) => error.code === 'WEB_FETCH_BAD_RESPONSE',
  )
  assert.throws(
    () => mapScrapeResponse({ success: false, error: 'quota exceeded' }, 'https://x.example/', 100),
    (error) => error.code === 'WEB_FETCH_BAD_RESPONSE' && /quota exceeded/.test(error.message),
  )
})

test('Firecrawl transport, HTTP, and JSON failures carry stable codes', async () => {
  const httpError = await startServer((request, response) => {
    response.writeHead(401, { 'content-type': 'text/plain' })
    response.end('bad key')
  })
  const first = new Context()
  try {
    await first.plugin(WebRuntime, { fetchProvider: 'firecrawl' })
    await first.plugin(webFetchFirecrawl, { apiKey: 'wrong', baseURL: httpError.base })
    await assert.rejects(
      first.web.fetch({ url: 'https://example.com/' }),
      (error) => error.code === 'WEB_FETCH_HTTP_ERROR' && /401/.test(error.message),
    )
  } finally {
    await first.fiber.dispose()
    await httpError.close()
  }

  const malformed = await startServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('not json')
  })
  const second = new Context()
  try {
    await second.plugin(WebRuntime, { fetchProvider: 'firecrawl' })
    await second.plugin(webFetchFirecrawl, { baseURL: malformed.base })
    await assert.rejects(
      second.web.fetch({ url: 'https://example.com/' }),
      (error) => error.code === 'WEB_FETCH_BAD_RESPONSE',
    )
  } finally {
    await second.fiber.dispose()
    await malformed.close()
  }

  const broken = await startServer((request) => request.socket.destroy())
  const third = new Context()
  try {
    await third.plugin(WebRuntime, { fetchProvider: 'firecrawl' })
    await third.plugin(webFetchFirecrawl, { baseURL: broken.base, timeoutMs: 1_000 })
    await assert.rejects(
      third.web.fetch({ url: 'https://example.com/' }),
      (error) => error.code === 'WEB_FETCH_FAILED',
    )
  } finally {
    await third.fiber.dispose()
    await broken.close()
  }
})

test('keyless activation works and invalid config fails at activation', async () => {
  const provider = new FirecrawlFetchProvider({
    baseURL: 'https://api.firecrawl.dev/v2',
    timeoutMs: 60_000,
    maxBodyChars: 100_000,
    onlyMainContent: false,
    waitForMs: 0,
    maxAgeMs: 0,
  })
  assert.equal(provider.available(), true)

  assert.throws(
    () => webFetchFirecrawl.apply(new Context(), { timeoutMs: 999 }),
    (error) => error.code === 'WEB_FETCH_INVALID_CONFIG',
  )
  assert.throws(
    () => webFetchFirecrawl.apply(new Context(), { apiKeyEnv: '  ' }),
    (error) => error.code === 'WEB_FETCH_INVALID_CONFIG',
  )
  assert.throws(
    () => webFetchFirecrawl.apply(new Context(), { baseURL: 'ftp://example.com' }),
    (error) => error.code === 'WEB_FETCH_INVALID_CONFIG',
  )
  assert.throws(
    () => webFetchFirecrawl.apply(new Context(), { baseURL: 'https://example.com/?x=1' }),
    (error) => error.code === 'WEB_FETCH_INVALID_CONFIG',
  )
  assert.throws(
    () => webFetchFirecrawl.apply(new Context(), { onlyMainContent: 'yes' }),
    (error) => error.code === 'WEB_FETCH_INVALID_CONFIG',
  )

  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { fetchProvider: 'firecrawl' })
    await ctx.plugin(webFetchFirecrawl, {})
  } finally {
    await ctx.fiber.dispose()
  }
})
