/**
 * Additive preset tests. They resolve the registry and mount the Seed profile
 * with dummy credentials; no model or network call is made.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { formatPresetList, listPresets, resolvePreset } from '../lib/app/presets.js'
import { mountTree } from '../lib/app/mount.js'

test('the preset registry lists the default and the Seed preset', async () => {
  const presets = await listPresets()
  assert.ok(presets.some((preset) => preset.id === 'chat.deepseek' && preset.isDefault))
  const seed = presets.find((preset) => preset.id === 'chat.seed')
  assert.equal(seed?.requires?.includes('ARK_API_KEY'), true)
  assert.match(await formatPresetList(), /chat\.seed/)
  assert.match(await formatPresetList(), /crawl\.tavily/)
  assert.match(await formatPresetList(), /chat\.fusion/)
  assert.match(await formatPresetList(), /crawl\.fusion/)
  assert.match(await resolvePreset('chat.seed'), /presets[\\/]chat\.seed\.yml$/)
  assert.match(await resolvePreset('chat.deepseek'), /cordis\.yml$/)
  assert.match(await resolvePreset('chat.fusion'), /cordis\.fusion\.yml$/)
  assert.match(await resolvePreset('crawl.tavily'), /cordis\.crawl\.tavily\.yml$/)
  assert.match(await resolvePreset('crawl.fusion'), /cordis\.crawl\.fusion\.yml$/)
})

test('invalid preset ids and missing presets fail with stable codes', async () => {
  await assert.rejects(resolvePreset('../cordis.yml'), (error) => error.code === 'PRESET_INVALID_NAME')
  await assert.rejects(resolvePreset('not-installed'), (error) => error.code === 'PRESET_NOT_FOUND')
})

test('the Seed preset mounts Seed as the only model adapter', async () => {
  const previousArk = process.env.ARK_API_KEY
  const previousDeepseek = process.env.DEEPSEEK_API_KEY
  process.env.ARK_API_KEY = 'test-ark-key'
  process.env.DEEPSEEK_API_KEY = 'test-deepseek-key'
  const ctx = new Context()
  try {
    await mountTree(ctx, await resolvePreset('chat.seed'))
    assert.equal(ctx.llm.resolve().id, 'seed')
    assert.equal(ctx.llm.resolveRoute().model, 'doubao-seed-1-6-250615')
    assert.deepEqual(
      ctx.tools.schemas().map((tool) => tool.name).sort(),
      ['crawl_topic', 'read', 'web_fetch', 'web_search'],
    )
  } finally {
    await ctx.fiber.dispose()
    if (previousArk === undefined) delete process.env.ARK_API_KEY
    else process.env.ARK_API_KEY = previousArk
    if (previousDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previousDeepseek
  }
})

test('the fusion preset mounts both search backends as selected', async () => {
  const previousDeepseek = process.env.DEEPSEEK_API_KEY
  const previousTavily = process.env.TAVILY_API_KEY
  process.env.DEEPSEEK_API_KEY = 'test-deepseek-key'
  process.env.TAVILY_API_KEY = 'test-tavily-key'
  const ctx = new Context()
  try {
    await mountTree(ctx, await resolvePreset('chat.fusion'))
    assert.deepEqual(ctx.web.searchSelection(), { ids: ['tavily', 'deepseek'], strategy: 'rrf' })
    assert.deepEqual(
      ctx.web.listSearchProviders().filter((provider) => provider.selected).map((provider) => provider.id),
      ['tavily', 'deepseek'],
    )
  } finally {
    await ctx.fiber.dispose()
    if (previousDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previousDeepseek
    if (previousTavily === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousTavily
  }
})
