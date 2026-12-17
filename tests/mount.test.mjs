/**
 * Mounts the complete plugin tree and verifies the wired behavior: every
 * service activates under the declared `inject` graph, the advertised tools
 * are registered, the filesystem seam reads real bytes, and disposal unwinds
 * every service key.
 *
 * The DeepSeek and Tavily plugins resolve credentials at mount time, so the
 * test supplies dummy keys. No network call is made here.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'

import LlmRuntime from '../lib/core/llm/index.js'
import SessionStore from '../lib/core/session/index.js'
import SystemPrompt from '../lib/core/system-prompt/index.js'
import ToolsService from '../lib/core/tools/index.js'
import AgentRegistry from '../lib/core/agent/index.js'
import AgentLoop from '../lib/core/agent-loop/index.js'
import WebRuntime from '../lib/core/web/index.js'
import TimelineService from '#core/timeline'
import * as toolTimeline from '#plugin/tool-timeline'
import CrawlService from '../lib/core/crawl/index.js'
import FileSystem from '../lib/core/fs/index.js'
import * as llmDeepseek from '../lib/plugins/providers/deepseek/index.js'
import * as webSearchTavily from '../lib/plugins/websearch/tavily/index.js'
import * as webFetchHttp from '../lib/plugins/providers/web-fetch-http/index.js'
import * as toolWeb from '../lib/plugins/tools/web/index.js'
import * as toolCrawl from '../lib/plugins/tools/crawl/index.js'
import * as fsLocal from '../lib/plugins/providers/fs-local/index.js'
import * as toolFs from '../lib/plugins/tools/fs/index.js'

const SERVICE_KEYS = ['llm', 'sessions', 'systemPrompt', 'tools', 'agents', 'agentLoop', 'web', 'crawl', 'fs', 'timeline']

process.env.DEEPSEEK_API_KEY ??= 'test-key'
process.env.TAVILY_API_KEY ??= 'test-key'

async function mountTree() {
  const ctx = new Context()
  for (const plugin of [
    LlmRuntime,
    SessionStore,
    SystemPrompt,
    ToolsService,
    AgentRegistry,
    AgentLoop,
    WebRuntime,
    CrawlService,
    TimelineService,
    toolTimeline,
    FileSystem,
    llmDeepseek,
    webSearchTavily,
    webFetchHttp,
    toolWeb,
    toolCrawl,
    fsLocal,
    toolFs,
  ]) {
    await ctx.plugin(plugin, {})
  }
  return ctx
}

test('the full plugin tree activates every service key', async () => {
  const ctx = await mountTree()
  try {
    const mounted = SERVICE_KEYS.filter((key) => ctx[key] !== undefined)
    assert.deepEqual(mounted, SERVICE_KEYS)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('the mounted tree registers the model-visible tools and prompt guidance', async () => {
  const ctx = await mountTree()
  try {
    const names = ctx.tools.schemas().map((schema) => schema.name).sort()
    assert.deepEqual(names, ['build_timeline', 'calculate_changes', 'crawl_topic', 'read', 'web_fetch', 'web_search'])

    const prompt = ctx.systemPrompt.assemble()
    assert.match(prompt, /You are a helpful assistant/)
    assert.match(prompt, /web_search/)
    assert.match(prompt, /Search result dates describe the source observation or provider label/)
    assert.match(prompt, /web_fetch/)
    assert.match(prompt, /read/)
    assert.match(prompt, /crawl_topic/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('the filesystem seam reaches the real working directory', async () => {
  const ctx = await mountTree()
  try {
    const result = await ctx.fs.readFile('README.md')
    assert.match(result.path, /README\.md$/)
    assert.match(result.content, /agent-crawler-demo/)
    assert.equal(result.truncated, false)
    assert.ok(result.totalLines > 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('misconfigured web requests fail at the seam boundary', async () => {
  const ctx = await mountTree()
  try {
    await assert.rejects(
      ctx.web.fetch({ url: 'ftp://example.com/file' }),
      (error) => error.code === 'WEB_INVALID_URL',
    )
    await assert.rejects(
      ctx.web.search({ query: '   ' }),
      (error) => error.code === 'WEB_INVALID_REQUEST',
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('disposing the tree removes every service key', async () => {
  const ctx = await mountTree()
  await ctx.fiber.dispose()

  for (const key of SERVICE_KEYS) {
    assert.equal(ctx[key], undefined, `ctx.${key} must be unregistered`)
  }
})
