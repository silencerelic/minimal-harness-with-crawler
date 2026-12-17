/**
 * Minimal Cordis integration test: a real DeepSeek adapter and search provider
 * talk to local mock endpoints, the model requests `web_search`, the tool runs
 * a native search, and the model answers with the returned source. Everything
 * stays offline; the API key is a dummy value.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'

import LlmRuntime, { createUserMessage } from '../lib/core/llm/index.js'
import * as llmDeepseek from '../lib/plugins/providers/deepseek/index.js'
import SessionStore from '../lib/core/session/index.js'
import SystemPrompt from '../lib/core/system-prompt/index.js'
import ToolsService from '../lib/core/tools/index.js'
import AgentRegistry from '../lib/core/agent/index.js'
import AgentLoop from '../lib/core/agent-loop/index.js'
import WebRuntime from '../lib/core/web/index.js'
import * as webSearchDeepseek from '../lib/plugins/websearch/deepseek/index.js'
import * as toolWeb from '../lib/plugins/tools/web/index.js'

const SEARCH_QUERY = 'cordis plugin lifecycle'
const SOURCE_URL = 'https://cordis.example/guide'

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function writeSse(response, events) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`)
  response.end('data: [DONE]\n\n')
}

async function mountRuntime(baseURL) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(llmDeepseek, { apiKey: 'test-key', baseURL })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: 'You are a research assistant.' })
  await ctx.plugin(ToolsService)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(WebRuntime)
  await ctx.plugin(webSearchDeepseek, {
    apiKey: 'test-key',
    baseURL: `${baseURL}/anthropic/v1`,
  })
  await ctx.plugin(toolWeb, { search: true, fetch: false })
  return ctx
}

test('a Cordis agent turn calls llm and web_search through their seams', async () => {
  const llmBodies = []
  const searchBodies = []

  const server = createServer(async (request, response) => {
    try {
      const body = JSON.parse(await readBody(request))

      if (request.method === 'POST' && request.url === '/chat/completions') {
        llmBodies.push(body)
        if (llmBodies.length === 1) {
          writeSse(response, [
            {
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: 'call-search-1',
                    type: 'function',
                    function: {
                      name: 'web_search',
                      arguments: JSON.stringify({ queries: [SEARCH_QUERY] }),
                    },
                  }],
                },
              }],
            },
            { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          ])
        } else {
          writeSse(response, [
            { choices: [{ delta: { content: `A Cordis plugin is a reversible effect. Source: ${SOURCE_URL}` } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
          ])
        }
        return
      }

      if (request.method === 'POST' && request.url === '/anthropic/v1/messages') {
        searchBodies.push(body)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          content: [
            {
              type: 'web_search_tool_result',
              content: [{
                type: 'web_search_result',
                url: SOURCE_URL,
                title: 'Cordis Guide',
              }],
            },
            {
              type: 'text',
              text: 'Search completed.',
              citations: [{
                url: SOURCE_URL,
                cited_text: 'Cordis plugins are reversible effects.',
              }],
            },
          ],
        }))
        return
      }

      response.writeHead(404, { 'content-type': 'text/plain' })
      response.end('not found')
    } catch (error) {
      response.writeHead(500, { 'content-type': 'text/plain' })
      response.end(error instanceof Error ? error.message : String(error))
    }
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const baseURL = `http://127.0.0.1:${address.port}`
  const ctx = await mountRuntime(baseURL)

  try {
    const session = ctx.sessions.create({ cwd: process.cwd() })
    ctx.sessions.append(session, {
      type: 'user/message',
      message: createUserMessage({
        content: [{ type: 'text', text: 'What is a Cordis plugin?' }],
      }),
    })
    const agent = await ctx.agents.create({ sessionId: session })

    await ctx.agentLoop.runTurn(agent)

    assert.equal(llmBodies.length, 2)
    assert.ok(llmBodies[0].tools.some((tool) => tool.function.name === 'web_search'))
    assert.ok(!llmBodies[0].tools.some((tool) => tool.function.name === 'web_fetch'))
    assert.equal(llmBodies[1].messages.at(-1).role, 'tool')
    assert.match(llmBodies[1].messages.at(-1).content, /cordis\.example\/guide/)

    assert.equal(searchBodies.length, 1)
    assert.equal(searchBodies[0].messages[0].content[0].text, SEARCH_QUERY)
    assert.equal(searchBodies[0].tools[0].type, 'web_search_20250305')
    assert.equal(searchBodies[0].system, webSearchDeepseek.SEARCH_DIRECTIVE)

    const events = ctx.sessions.events(session)
    assert.deepEqual(events.map((event) => event.type), [
      'user/message',
      'turn/start',
      'assistant/message',
      'tool/call',
      'tool/result',
      'assistant/message',
      'turn/end',
    ])
    const toolResult = events.find((event) => event.type === 'tool/result')
    assert.equal(toolResult?.message.isError, false)
    assert.equal(toolResult.message.role, 'tool')
    assert.match(toolResult.message.content[0].text, /Cordis Guide/)
    assert.match(toolResult.message.content[0].text, /reversible effects/)

    const final = events.at(-2)
    assert.equal(final.type, 'assistant/message')
    assert.equal(final.message.role, 'assistant')
    assert.equal(final.message.source.provider, 'deepseek')
    assert.equal(final.message.source.model, 'deepseek-flash')
    assert.deepEqual(final.message.content, [{
      type: 'text',
      text: `A Cordis plugin is a reversible effect. Source: ${SOURCE_URL}`,
    }])

    console.log(`[demo] web_search result: ${toolResult.message.content[0].text.replace(/\n/g, ' | ')}`)
    console.log(`[demo] final answer: ${final.message.content[0].text}`)
  } finally {
    await ctx.fiber.dispose()
    await new Promise((resolve) => server.close(resolve))
  }
})
