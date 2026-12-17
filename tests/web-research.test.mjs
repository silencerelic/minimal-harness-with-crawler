import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createToolResultMessage, createAssistantMessage, createUserMessage } from '../lib/core/llm/index.js'
import { inspectFetch } from '../lib/core/extract/quality.js'
import SessionStore from '../lib/core/session/index.js'
import SystemPrompt from '../lib/core/system-prompt/index.js'
import Tools from '../lib/core/tools/index.js'
import WebRuntime from '../lib/core/web/index.js'
import * as toolWeb from '../lib/plugins/tools/web/index.js'
import { prepareDocument } from '../lib/plugins/tools/web/document.js'
import { mapScrapeResponse } from '../lib/plugins/providers/web-fetch-firecrawl/provider.js'
import { HttpFetchProvider } from '../lib/plugins/providers/web-fetch-http/provider.js'
import { OpenAICompatibleAdapter } from '../lib/plugins/providers/openai-compatible/adapter.js'

const origin = 'https://example.org'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlC8AAAAASUVORK5CYII='
const html = (url, content, statusCode = 200) => ({ url, statusCode, body: { kind: 'html', content }, truncated: false })
const text = (url, content) => ({ ...html(url, content), body: { kind: 'text', content } })
const provider = (id, fetch, supportsImages = false) => ({ id, available: () => true, fetch, supportsImages })

async function setup(t, webConfig = { fetchProvider: 'fixture' }) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(Tools)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(WebRuntime, webConfig)
  await ctx.plugin(toolWeb, {
    fetchExtractHtml: true, reuseObservations: true, fetchPreviewChars: 300, fetchChunkChars: 1_200, fetchFailureHintAfter: 2,
  })
  const sessionId = ctx.sessions.create()
  const agent = { id: 'agent', sessionId }
  ctx.sessions.append(sessionId, { type: 'turn/start', turnId: 'first' })
  let serial = 0
  const run = async (name, args, options) => {
    const [result] = await ctx.tools.execute([{ id: String(++serial), name, args }], { agent, ...options })
    return result
  }
  return { ctx, sessionId, fetch: (args, options) => run('web_fetch', args, options), search: args => run('web_search', args) }
}

test('response quality distinguishes shells, interstitials, short findings and rate limits', () => {
  assert.equal(inspectFetch(html(origin, '<h1>学院</h1>')).status, 'thin')
  assert.equal(inspectFetch(html(origin, '<head><title>Example</title></head><body></body>')).status, 'empty')
  assert.equal(inspectFetch(html(origin, '<h1>验证码</h1>')).status, 'verification')
  const login = '<title>Profile</title><form><h1>Scan to Log In</h1><p>Use Password</p></form>'
  assert.equal(inspectFetch(html(origin, login)).status, 'login_required')
  assert.equal(inspectFetch(html(origin, '<p>位置：上海</p>')).status, 'ok')
  assert.equal(inspectFetch(html(origin, '<p>年龄25</p>')).status, 'ok')
  assert.equal(inspectFetch(html(origin, '<figure><img src="diagram.png"></figure>')).status, 'media')
  assert.equal(inspectFetch(html(origin, '', 429)).status, 'rate_limited')
})

test('a thin page can fall back, while a login or late fallback stays with the primary', async t => {
  const { ctx, fetch } = await setup(t, {
    fetchProviders: ['fixture', 'backup'], fetchFallbackOnUnusable: true, fetchFallbackMinRemainingMs: 3_000,
  })
  let backup = 0
  ctx.web.registerFetchProvider(provider('fixture', async ({ url }) =>
    url.endsWith('/login') ? html(url, '<h1>Scan to Log In</h1><p>Use Password</p>')
      : html(url, '<h1>学院</h1>')))
  ctx.web.registerFetchProvider(provider('backup', async ({ url }) => {
    backup++
    return html(url, '<ul><li><a href="/notice">Notice</a><time datetime="2025-09-02">Sep 2</time></li></ul>')
  }))
  const result = await fetch({ url: origin + '/list' })
  assert.match(result.content[0].text, /Notice[\s\S]*WEB_FETCH_THIN/)
  const blocked = await fetch({ url: origin + '/login' })
  assert.match(blocked.content[0].text, /login_required/)
  const late = await fetch({ url: origin + '/late' }, { researchDeadline: Date.now() + 100 })
  assert.match(late.content[0].text, /WEB_FETCH_INSUFFICIENT_TIME/)
  assert.equal(backup, 1)
})

test('notebook chunks reuse the page and retain images as model-visible attachments', async t => {
  const { ctx, sessionId, fetch } = await setup(t)
  let calls = 0
  const url = origin + '/experiment.ipynb'
  const notebook = {
    nbformat: 4, metadata: { noise: 'A'.repeat(5000) },
    cells: [
      { cell_type: 'markdown', source: ['A'.repeat(2300)] },
      { cell_type: 'code', source: ['plot(epochs, accuracy)'], outputs: [
        { output_type: 'display_data', data: { 'image/png': [png.slice(0, 42), png.slice(42)], 'text/plain': ['Chart'] } },
      ] },
    ],
  }
  ctx.web.registerFetchProvider(provider('fixture', async () => {
    calls++
    const wrapped = '<!doctype html><html><body><pre>'
      + JSON.stringify(notebook).replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace('"Chart"', '"Chart\n"') + '</pre></body></html>'
    return mapScrapeResponse({ success: true, data: { html: wrapped } }, url, 100_000)
  }))
  const preview = await fetch({ url })
  const body = preview.content[0].text
  assert.match(body, /image references in the document/)
  assert.doesNotMatch(body, /iVBOR|A{50}/)
  const longer = await fetch({ url, view: 'full' })
  assert.match(longer.content[0].text, /plot\(epochs, accuracy\)/)
  assert.match(longer.content[0].text, /Image 1 .*cells.*\[1\].*outputs/)
  assert.match(longer.content[0].text, /Document structure may be incomplete/)
  assert.match(longer.content[0].text, /Reused/)
  const repeated = await fetch({ url })
  assert.match(repeated.content[0].text, /Same observation and view as fetch call 1/)
  const image = await fetch({ url, image: 1 })
  assert.equal(image.content[1].type, 'image')
  assert.equal(image.content[1].data, png)
  assert.equal(calls, 1)
  const event = ctx.sessions.append(sessionId, { type: 'tool/result', message: createToolResultMessage({
    callId: 'image', content: image.content, isError: false,
  }) })
  assert.equal(ctx.sessions.deriveMessages(sessionId).at(-1), event.message)
  ctx.sessions.append(sessionId, { type: 'turn/end', turnId: 'first' })
  ctx.sessions.append(sessionId, { type: 'turn/start', turnId: 'second' })
  await fetch({ url })
  assert.equal(calls, 2)
})

test('record focus binds a picture to its own record and handles a denied image', async t => {
  const { ctx, fetch } = await setup(t)
  const url = origin + '/feed'
  const imageUrl = origin + '/asset?b=2&a=1'
  ctx.web.registerFetchProvider(provider('fixture', async () => text(url, JSON.stringify({
    records: [
      { title: 'Older event', original_pic: origin + '/wrong.png' },
      { title: 'Target <b>announcement</b>', original_pic: imageUrl },
    ],
  }))))
  ctx.web.registerFetchProvider(provider('media', async request => {
    assert.deepEqual(request, { url: imageUrl, image: true })
    return html(request.url, '', 403)
  }, true))
  const found = await fetch({ url, focus: 'Target announcement' })
  assert.match(found.content[0].text, /\/records\/1[\s\S]*Target.*\[image 2\]/s)
  assert.doesNotMatch(found.content[0].text, /wrong\.png/)
  const denied = await fetch({ url, image: 2 })
  assert.equal(denied.content.length, 1)
  assert.match(denied.content[0].text, /HTTP 403/)
})

test('a known public image URL can be read without refetching a malformed list', async t => {
  const { ctx, fetch } = await setup(t)
  const url = origin + '/chart'
  let calls = 0
  ctx.web.registerFetchProvider(provider('fixture', async () => assert.fail('Should use the image provider')))
  ctx.web.registerFetchProvider(provider('media', async request => {
    calls++
    assert.deepEqual(request, { url, image: true })
    return { ...text(url, ''), image: { mediaType: 'image/png', data: png } }
  }, true))
  const image = await fetch({ url, view: 'image' })
  assert.equal(image.content[1].data, png)
  await fetch({ url: url + '#duplicate', view: 'image' })
  assert.equal(calls, 1)
})

test('malformed JSON can list intact picture URLs and preserves unknown record ownership', () => {
  const doc = prepareDocument(text(origin,
    '{"title":"Bad "quote","records":[{"original_pic":"https://example.org/chart.png"}'), '')
  assert.equal(doc.incomplete, true)
  assert.equal(doc.sourceRecords, undefined)
  assert.equal(doc.images[0].url, 'https://example.org/chart.png')
  assert.match(doc.images[0].location, /Unparsed field original_pic/)
  assert.match(doc.text, /chart\.png" \[image 1\]/)
})

test('record inspection compares values within the specified account and field', async t => {
  const { ctx, fetch } = await setup(t)
  const url = origin + '/responses'
  ctx.web.registerFetchProvider(provider('fixture', async () => text(url, JSON.stringify({ records: [
    { owner: 'a', title: 'Topic A', likes: 7 },
    { owner: 'b', title: 'Another subject', likes: 90 },
    { owner: 'a', title: 'Topic C', likes: 51 },
    { owner: 'a', title: 'No displayed likes' },
  ] }))))
  const result = await fetch({ url, inspect: { mode: 'maximum', path: '/records', metric: '/likes',
    where: { '/owner': 'a' }, fields: ['/title', '/owner', '/location'] } })
  assert.match(result.content[0].text, /"observed": 51/)
  assert.match(result.content[0].text, /"missing": 1/)
  assert.match(result.content[0].text, /"overallCoverage": "unverified"/)
  assert.match(result.content[0].text, /"\/location": "\[missing or structured field\]"/)
  assert.doesNotMatch(result.content[0].text, /Another subject/)
})

test('list inspection counts date boundaries, preserves conflicts, and avoids total coverage claims', async t => {
  const { ctx, fetch } = await setup(t)
  const url = origin + '/list'
  const row = (name, date) => `<li><a href="/${name}">${name}</a><time datetime="${date}">${date}</time></li>`
  ctx.web.registerFetchProvider(provider('fixture', async () => html(url,
    '<nav><a rel="next" href="/page2">Next page</a></nav><ul>'
    + row('before', '2025-08-31') + row('entry', '2025-09-01') + row('entry', '2025-09-01')
    + row('conflict', '2025-09-01') + row('conflict', '2025-10-03')
    + row('last', '2025-09-30') + row('after', '2025-10-01') + '</ul>')))
  const preview = await fetch({ url })
  assert.match(preview.content[0].text, /Next page: https:\/\/example.org\/page2/)
  const counts = await fetch({ url, inspect: { mode: 'dates', path: '/rows', metric: '/dateLabel', identity: '/url',
    from: '2025-09-01', through: '2025-09-30' } })
  assert.match(counts.content[0].text, /"observedCount": 2/)
  assert.match(counts.content[0].text, /"conflicts": 1/)
  assert.match(counts.content[0].text, /"overallCoverage": "unverified"/)
})

test('search reuses identical requests and compresses excerpts without hiding changed dates', async t => {
  const { ctx, search } = await setup(t, { searchProvider: 'fixture' })
  let calls = 0
  ctx.web.registerSearchProvider({
    id: 'fixture', available: () => true, async search({ query }) {
      calls++
      return { sources: [{ url: origin, snippet: 'A valid excerpt from the same source. '.repeat(10),
        publishedAt: query === 'changed' ? '2025-09-02' : '2025-09-01' }], truncated: false }
    },
  })
  const first = await search({ queries: ['first'] })
  const duplicate = await search({ queries: ['first'] })
  const close = await search({ queries: ['close'] })
  const changed = await search({ queries: ['changed'] })
  assert.equal(calls, 3)
  assert.match(first.content[0].text, /publication label: 2025-09-01/)
  assert.match(duplicate.content[0].text, /Reused/)
  assert.match(close.content[0].text, /same excerpt as search call/)
  assert.match(changed.content[0].text, /publication label: 2025-09-02[\s\S]*A valid excerpt/)
})

test('adapter writes one result per tool before projecting recorded images into vision input', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
  })
  const messages = [
    createUserMessage({ content: [{ type: 'text', text: 'Read the figure.' }] }),
    createAssistantMessage({ provider: 'mock', model: 'mock', content: ['image', 'text'].map(id =>
      ({ type: 'tool-call', id, name: 'web_fetch', arguments: '{}' })) }),
    createToolResultMessage({ callId: 'image', isError: false, content: [
      { type: 'text', text: 'Chart from the experiment.' }, { type: 'image', data: png, mediaType: 'image/png' },
    ] }),
    createToolResultMessage({ callId: 'text', isError: false, content: [{ type: 'text', text: 'Page excerpt.' }] }),
  ]
  for (const supportsImages of [true, false]) {
    const adapter = new OpenAICompatibleAdapter({
      id: 'mock', label: 'Mock', baseURL: origin, apiKey: 'test', model: 'test', stream: false, supportsImages,
    })
    for await (const _ of adapter.stream({ messages })) { /* Drain the request. */ }
  }
  assert.deepEqual(requests[0].messages.map(message => message.role), ['user', 'assistant', 'tool', 'tool', 'user'])
  assert.equal(requests[0].messages[4].content[1].image_url.url, 'data:image/png;base64,' + png)
  assert.deepEqual(requests[1].messages.map(message => message.role), ['user', 'assistant', 'tool', 'tool'])
  assert.doesNotMatch(JSON.stringify(requests[1]), /iVBOR/)
})

test('direct image retrieval refuses nonpublic destinations before transport', async t => {
  const http = new HttpFetchProvider({
    publicOnly: true, timeoutMs: 1_000, maxResponseBytes: 10_000, maxBodyChars: 1_000, maxRedirects: 2, userAgent: 'test',
  })
  t.after(() => http.dispose())
  for (const url of ['http://127.0.0.1/x', 'http://169.254.169.254/x', 'http://[::1]/x', 'http://user:pass@8.8.8.8/x']) {
    await assert.rejects(http.fetch({ url, image: true }), { code: 'WEB_INVALID_URL' })
  }
})
