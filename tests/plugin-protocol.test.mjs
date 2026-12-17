/**
 * Verifies that every plugin module exposes the Cordis plugin shape the
 * architecture promises: services default-export a Service subclass; tool and
 * provider modules export name/inject/Config/apply.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { Service } from '@deepseek-ai/cordis'

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** Every profile shipped by the repository, including preset-only profiles. */
const profileFiles = [
  ...readdirSync(new URL('../profiles/', import.meta.url))
    .filter((file) => file.endsWith('.yml'))
    .map((file) => `profiles/${file}`),
  ...readdirSync(new URL('../presets/', import.meta.url))
    .filter((file) => file.endsWith('.yml') && file !== 'index.yml')
    .map((file) => `presets/${file}`),
]

/** Extract the package name from a bare specifier. */
function packageNameOf(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

const servicePlugins = [
  ['../lib/core/timeline/index.js', 'timeline', 'TimelineService'],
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
  ['../lib/plugins/tools/timeline/index.js', 'tool-timeline', ['tools', 'timeline', 'sessions']],
  ['../lib/plugins/providers/deepseek/index.js', 'llm-deepseek', ['llm']],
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
  '../lib/core/timeline/index.js',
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

test('profiles use package-independent logical names that resolve', () => {
  const imports = packageJson.imports
  assert.ok(imports !== null && typeof imports === 'object', 'package.json must declare imports')
  for (const [specifier, target] of Object.entries(imports)) {
    assert.match(specifier, /^#(?:core|plugin)\//)
    assert.equal(typeof target, 'string', `${specifier} must map to one target`)
    const path = new URL(`../${target.replace(/^\.\//, '')}`, import.meta.url)
    assert.ok(existsSync(path), `${specifier} target ${target} must exist`)
  }

  const dependencies = new Set(Object.keys(packageJson.dependencies ?? {}))
  for (const file of profileFiles) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    for (const match of text.matchAll(/^\s*name:\s*'([^']+)'/gm)) {
      const specifier = match[1]
      assert.ok(
        !specifier.startsWith(`${packageJson.name}/`),
        `${file} must not depend on the package name: ${specifier}`,
      )
      assert.ok(
        !specifier.startsWith('.'),
        `${file} must use a logical import name instead of the relative path ${specifier}`,
      )
      assert.ok(
        specifier.startsWith('#') || dependencies.has(packageNameOf(specifier)),
        `${file}: ${specifier} must be an internal # import or a declared dependency`,
      )
    }
  }
})

/** Read plugin names from one Cordis profile and assert they resolve. */
async function profileRows(file) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const rows = [...text.matchAll(/^\s*name:\s*'([^']+)'/gm)].map((match) => match[1])
  assert.equal(new Set(rows).size, rows.length, `${file}: no duplicate plugin rows`)

  for (const specifier of rows) {
    assert.ok(
      !specifier.startsWith('.'),
      `${file}: use a logical import name instead of the relative path ${specifier}`,
    )
    const module = await import(specifier)
    const isService = typeof module.default === 'function'
    const isApplyPlugin = typeof module.apply === 'function'
    assert.ok(isService || isApplyPlugin, `${specifier} must resolve to a Cordis plugin`)
  }
  return rows
}

test('cordis.yml mounts every plugin exactly once', async () => {
  const rows = await profileRows('profiles/cordis.yml')
  assert.equal(rows.length, 21, '21 rows: 10 services + 10 plugins + timer')
})

test('cordis.crawl.yml mounts the Brave-backed crawl tree', async () => {
  const rows = await profileRows('profiles/cordis.crawl.yml')
  assert.deepEqual(rows, [
    '#core/web',
    '#plugin/web-search-brave',
    '#plugin/web-fetch-http',
    '#core/crawl',
  ])
})

test('cordis.crawl.deepseek.yml mounts the DeepSeek-backed crawl tree', async () => {
  const rows = await profileRows('profiles/cordis.crawl.deepseek.yml')
  assert.deepEqual(rows, [
    '#core/web',
    '#plugin/web-search-deepseek',
    '#plugin/web-fetch-http',
    '#core/crawl',
  ])
})

test('cordis.crawl.firecrawl.yml mounts the DeepSeek + Firecrawl crawl tree', async () => {
  const rows = await profileRows('profiles/cordis.crawl.firecrawl.yml')
  assert.deepEqual(rows, [
    '#core/web',
    '#plugin/web-search-deepseek',
    '#plugin/web-fetch-firecrawl',
    '#core/crawl',
  ])
})

test('cordis.crawl.tavily.yml mounts the Tavily + Firecrawl crawl tree', async () => {
  const rows = await profileRows('profiles/cordis.crawl.tavily.yml')
  assert.deepEqual(rows, [
    '#core/web',
    '#plugin/web-search-tavily',
    '#plugin/web-fetch-firecrawl',
    '#core/crawl',
  ])
})

test('cordis.fusion.yml mounts both search backends for fusion', async () => {
  const rows = await profileRows('profiles/cordis.fusion.yml')
  assert.equal(rows.length, 21, '21 rows: 10 services + 10 plugins + timer')
  assert.ok(rows.includes('#plugin/web-search-tavily'))
  assert.ok(rows.includes('#plugin/web-search-deepseek'))
})

test('cordis.crawl.fusion.yml mounts the fused model-free crawl tree', async () => {
  const rows = await profileRows('profiles/cordis.crawl.fusion.yml')
  assert.deepEqual(rows, [
    '#core/web',
    '#plugin/web-search-tavily',
    '#plugin/web-search-deepseek',
    '#plugin/web-fetch-firecrawl',
    '#core/crawl',
  ])
})
