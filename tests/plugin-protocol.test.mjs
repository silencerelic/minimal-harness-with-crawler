/**
 * Verifies that every plugin module exposes the Cordis plugin shape the
 * architecture promises: services default-export a Service subclass; tool and
 * provider modules export name/inject/Config/apply.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Service } from '@deepseek-ai/cordis'

const servicePlugins = [
  ['../lib/core/llm/index.js', 'llm', 'LlmRuntime'],
  ['../lib/core/session/index.js', 'sessions', 'SessionStore'],
  ['../lib/core/system-prompt/index.js', 'systemPrompt', 'SystemPrompt'],
  ['../lib/core/tools/index.js', 'tools', 'ToolsService'],
  ['../lib/core/agent/index.js', 'agents', 'AgentRegistry'],
  ['../lib/core/agent-loop/index.js', 'agentLoop', 'AgentLoop'],
  ['../lib/core/web/index.js', 'web', 'WebRuntime'],
  ['../lib/core/crawl/index.js', 'crawl', 'CrawlService'],
  ['../lib/core/fs/index.js', 'fs', 'FileSystem'],
]

const applyPlugins = [
  ['../lib/plugins/providers/deepseek/index.js', 'llm-deepseek', ['llm']],
  ['../lib/plugins/providers/seed/index.js', 'llm-seed', ['llm']],
  ['../lib/plugins/websearch/deepseek/index.js', 'web-search-deepseek', ['web']],
  ['../lib/plugins/websearch/brave/index.js', 'web-search-brave', ['web']],
  ['../lib/plugins/websearch/tavily/index.js', 'web-search-tavily', ['web']],
  ['../lib/plugins/providers/web-fetch-http/index.js', 'web-fetch-http', ['web']],
  ['../lib/plugins/providers/web-fetch-firecrawl/index.js', 'web-fetch-firecrawl', ['web']],
  ['../lib/plugins/tools/web/index.js', 'tool-web', ['tools', 'web', 'systemPrompt']],
  ['../lib/plugins/tools/crawl/index.js', 'tool-crawl', ['tools', 'crawl', 'systemPrompt']],
  ['../lib/plugins/providers/fs-local/index.js', 'fs-local', ['fs']],
  ['../lib/plugins/tools/fs/index.js', 'tool-fs', ['tools', 'fs', 'systemPrompt']],
]

/** Services whose deployment-varying fields are declared as a Config schema. */
const configuredServices = new Set([
  '../lib/core/system-prompt/index.js',
  '../lib/core/agent-loop/index.js',
  '../lib/core/web/index.js',
  '../lib/core/crawl/index.js',
  '../lib/core/fs/index.js',
])

for (const [specifier, key, className] of servicePlugins) {
  test(`service ${specifier} claims ctx.${key}`, async () => {
    const module = await import(specifier)
    assert.equal(typeof module.default, 'function', `${specifier} must default-export a plugin`)
    assert.equal(module.default.name, className)
    assert.ok(module.default.prototype instanceof Service, `${className} must extend Service`)

    if (configuredServices.has(specifier)) {
      assert.equal(typeof module.default.Config, 'function', `${className} must declare a Config schema`)
      assert.equal(typeof module.default.Config({}), 'object')
    }
  })
}

for (const [specifier, name, inject] of applyPlugins) {
  test(`plugin ${specifier} declares its contract`, async () => {
    const module = await import(specifier)
    assert.equal(module.name, name)
    assert.deepEqual([...module.inject], inject)
    assert.equal(typeof module.apply, 'function')
    assert.equal(typeof module.Config, 'function', `${specifier} must export a schemastery Config`)

    const resolved = module.Config({})
    assert.equal(typeof resolved, 'object')
  })
}

/** Read plugin names from one Cordis profile and assert they resolve. */
async function profileRows(file) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const rows = [...text.matchAll(/^\s*name:\s*'([^']+)'/gm)].map((match) => match[1])
  assert.equal(new Set(rows).size, rows.length, `${file}: no duplicate plugin rows`)

  for (const specifier of rows) {
    const target = specifier.startsWith('.')
      ? new URL(`../${specifier.slice(2)}`, import.meta.url).href
      : specifier
    const module = await import(target)
    const isService = typeof module.default === 'function'
    const isApplyPlugin = typeof module.apply === 'function'
    assert.ok(isService || isApplyPlugin, `${specifier} must resolve to a Cordis plugin`)
  }
  return rows
}

test('cordis.yml mounts every plugin exactly once', async () => {
  const rows = await profileRows('cordis.yml')
  assert.equal(rows.length, 19, '19 rows: 9 services + 9 plugins + timer')
})

test('cordis.crawl.yml mounts the Brave-backed crawl tree', async () => {
  const rows = await profileRows('cordis.crawl.yml')
  assert.deepEqual(rows, [
    './lib/core/web/index.js',
    './lib/plugins/websearch/brave/index.js',
    './lib/plugins/providers/web-fetch-http/index.js',
    './lib/core/crawl/index.js',
  ])
})

test('cordis.crawl.deepseek.yml mounts the DeepSeek-backed crawl tree', async () => {
  const rows = await profileRows('cordis.crawl.deepseek.yml')
  assert.deepEqual(rows, [
    './lib/core/web/index.js',
    './lib/plugins/websearch/deepseek/index.js',
    './lib/plugins/providers/web-fetch-http/index.js',
    './lib/core/crawl/index.js',
  ])
})

test('cordis.crawl.firecrawl.yml mounts the DeepSeek + Firecrawl crawl tree', async () => {
  const rows = await profileRows('cordis.crawl.firecrawl.yml')
  assert.deepEqual(rows, [
    './lib/core/web/index.js',
    './lib/plugins/websearch/deepseek/index.js',
    './lib/plugins/providers/web-fetch-firecrawl/index.js',
    './lib/core/crawl/index.js',
  ])
})

test('cordis.crawl.tavily.yml mounts the Tavily + Firecrawl crawl tree', async () => {
  const rows = await profileRows('cordis.crawl.tavily.yml')
  assert.deepEqual(rows, [
    './lib/core/web/index.js',
    './lib/plugins/websearch/tavily/index.js',
    './lib/plugins/providers/web-fetch-firecrawl/index.js',
    './lib/core/crawl/index.js',
  ])
})

test('cordis.fusion.yml mounts both search backends for fusion', async () => {
  const rows = await profileRows('cordis.fusion.yml')
  assert.equal(rows.length, 19, '19 rows: 9 services + 9 plugins + timer')
  assert.ok(rows.includes('./lib/plugins/websearch/tavily/index.js'))
  assert.ok(rows.includes('./lib/plugins/websearch/deepseek/index.js'))
})

test('cordis.crawl.fusion.yml mounts the fused model-free crawl tree', async () => {
  const rows = await profileRows('cordis.crawl.fusion.yml')
  assert.deepEqual(rows, [
    './lib/core/web/index.js',
    './lib/plugins/websearch/tavily/index.js',
    './lib/plugins/websearch/deepseek/index.js',
    './lib/plugins/providers/web-fetch-firecrawl/index.js',
    './lib/core/crawl/index.js',
  ])
})
