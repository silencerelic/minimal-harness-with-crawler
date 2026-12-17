/**
 * Offline tests for the `/provider` command: listing, runtime switching, and
 * stable usage/selection errors. The command operates on a real `ctx.web`
 * registry with fake providers; no network call is made.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'

import WebRuntime from '../lib/core/web/index.js'
import { handleProviderCommand } from '../lib/app/providers.js'

function fakeSearch(id) {
  return {
    id,
    available: () => true,
    async search() {
      return { sources: [{ url: `https://${id}.example` }], truncated: false }
    },
  }
}

function fakeFetch(id) {
  return {
    id,
    available: () => true,
    async fetch(request) {
      return {
        url: request.url,
        statusCode: 200,
        body: { kind: 'text', content: id },
        truncated: false,
      }
    },
  }
}

test('the /provider command lists and switches both capabilities', async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {})
  ctx.web.registerSearchProvider(fakeSearch('one'))
  ctx.web.registerSearchProvider(fakeSearch('two'))
  ctx.web.registerFetchProvider(fakeFetch('alpha'))
  ctx.web.registerFetchProvider(fakeFetch('beta'))

  try {
    const listing = handleProviderCommand(ctx, '')
    assert.match(listing, /搜索：未选择（多个可用） · 可用：one, two/)
    assert.match(listing, /抓取：未选择（多个可用） · 可用：alpha, beta/)
    assert.match(listing, /\/provider search <id>/)

    assert.equal(handleProviderCommand(ctx, ' search two'), '搜索 provider 已切换为 two。')
    const searched = await ctx.web.search({ query: 'cordis' })
    assert.deepEqual(searched.sources, [{ url: 'https://two.example' }])
    assert.match(handleProviderCommand(ctx, ''), /搜索：two · 可用：one, two/)

    assert.equal(handleProviderCommand(ctx, ' fetch beta'), '抓取 provider 已切换为 beta。')
    const fetched = await ctx.web.fetch({ url: 'https://example.com' })
    assert.equal(fetched.body.content, 'beta')
    assert.match(handleProviderCommand(ctx, ''), /抓取：beta · 可用：alpha, beta/)

    assert.equal(handleProviderCommand(ctx, ' fetch alpha,beta'), '抓取 provider 已切换为 alpha + beta。')
    assert.match(handleProviderCommand(ctx, ''), /抓取：alpha \+ beta · 可用：alpha, beta/)
    const chained = await ctx.web.fetch({ url: 'https://example.com' })
    assert.equal(chained.body.content, 'alpha')
    assert.equal(chained.fetchedBy, 'alpha')
    assert.throws(
      () => handleProviderCommand(ctx, ' fetch alpha,alpha'),
      (error) => error.code === 'WEB_INVALID_PROVIDER',
    )

    assert.equal(handleProviderCommand(ctx, ' search one,two'), '搜索 provider 已切换为 one + two。')
    assert.match(handleProviderCommand(ctx, ''), /搜索：one \+ two（rrf）/)
    const fused = await ctx.web.search({ query: 'cordis' })
    assert.deepEqual(fused.sources.map((source) => source.url).sort(), [
      'https://one.example/',
      'https://two.example/',
    ])
    assert.deepEqual(fused.sources[0].foundBy, ['one'])

    assert.throws(
      () => handleProviderCommand(ctx, ' search one,one'),
      (error) => error.code === 'WEB_INVALID_PROVIDER',
    )
    assert.throws(
      () => handleProviderCommand(ctx, ' search missing'),
      (error) => error.code === 'WEB_PROVIDER_NOT_FOUND',
    )
    assert.throws(
      () => handleProviderCommand(ctx, ' other two'),
      (error) => error.code === 'PROVIDER_COMMAND_INVALID',
    )
    assert.throws(
      () => handleProviderCommand(ctx, ' search'),
      (error) => error.code === 'PROVIDER_COMMAND_INVALID',
    )
    assert.throws(
      () => handleProviderCommand(ctx, ' search one two'),
      (error) => error.code === 'PROVIDER_COMMAND_INVALID',
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('unavailable providers are listed but cannot be selected', async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {})
  ctx.web.registerSearchProvider({
    id: 'off',
    available: () => false,
    async search() {
      throw new Error('unused')
    },
  })

  try {
    const listing = handleProviderCommand(ctx, '')
    assert.match(listing, /搜索：未选择 · 可用：无 · 不可用：off/)
    assert.throws(
      () => handleProviderCommand(ctx, ' search off'),
      (error) => error.code === 'WEB_PROVIDER_UNAVAILABLE',
    )
  } finally {
    await ctx.fiber.dispose()
  }
})
