/**
 * Offline tests for the Seed (Doubao) LLM provider: OpenAI-compatible request
 * shaping, SSE mapping, route attribution, credential/model validation, and
 * reversible registration on `ctx.llm`. A local server stands in for Ark.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'

import LlmRuntime, { BlockAssembler, createUserMessage } from '../lib/core/llm/index.js'
import * as llmSeed from '../lib/plugins/providers/seed/index.js'

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

async function startServer(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}

test('Seed streams reasoning and text, requests usage, and attributes the route', async () => {
  const requests = []
  const local = await startServer(async (request, response) => {
    requests.push({
      url: new URL(request.url, 'http://localhost'),
      headers: request.headers,
      body: JSON.parse(await readBody(request)),
    })
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n')
    response.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n')
    response.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
    response.write('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n')
    response.end('data: [DONE]\n\n')
  })

  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(llmSeed, {
      apiKey: 'seed-test',
      baseURL: local.base,
      model: 'doubao-seed-test',
    })

    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }] })],
    })) {
      assembler.push(chunk)
    }

    assert.deepEqual(assembler.blocks(), [
      { type: 'reasoning', text: 'think' },
      { type: 'text', text: 'hello' },
    ])
    assert.deepEqual(assembler.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 })
    assert.deepEqual(assembler.finish, { kind: 'stop' })
    assert.deepEqual(ctx.llm.resolveRoute(), { provider: 'seed', model: 'doubao-seed-test' })

    assert.equal(requests.length, 1)
    assert.equal(requests[0].url.pathname, '/chat/completions')
    assert.equal(requests[0].headers.authorization, 'Bearer seed-test')
    assert.equal(requests[0].body.model, 'doubao-seed-test')
    assert.equal(requests[0].body.stream, true)
    assert.deepEqual(requests[0].body.stream_options, { include_usage: true })
    assert.equal(requests[0].body.messages[0].role, 'user')
    assert.equal(requests[0].body.messages[0].content, 'hi')
  } finally {
    await ctx.fiber.dispose()
    await local.close()
  }
})

test('Seed assembles tool calls and maps the finish reason', async () => {
  let requestBody
  const local = await startServer(async (request, response) => {
    requestBody = JSON.parse(await readBody(request))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"a.txt\\"}"}}]}}]}\n\n')
    response.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
    response.end('data: [DONE]\n\n')
  })

  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(llmSeed, { apiKey: 'seed-test', baseURL: local.base, model: 'doubao-seed-test' })

    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({
      messages: [createUserMessage({ content: [{ type: 'text', text: 'read a.txt' }] })],
      tools: [{
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      }],
    })) {
      assembler.push(chunk)
    }

    assert.deepEqual(assembler.blocks(), [{
      type: 'tool-call',
      id: 'call-1',
      name: 'read',
      arguments: '{"path":"a.txt"}',
    }])
    assert.deepEqual(assembler.finish, { kind: 'tool-calls' })
    assert.equal(requestBody.tools[0].type, 'function')
    assert.equal(requestBody.tools[0].function.name, 'read')
  } finally {
    await ctx.fiber.dispose()
    await local.close()
  }
})

test('Seed config fails early and registration is reversible', async () => {
  const previous = process.env.ARK_API_KEY
  delete process.env.ARK_API_KEY
  try {
    assert.throws(
      () => llmSeed.apply(new Context(), { model: 'doubao-seed-test' }),
      (error) => error.code === 'LLM_CREDENTIAL_MISSING' && /ARK_API_KEY/.test(error.message),
    )
    assert.throws(
      () => llmSeed.apply(new Context(), { apiKey: 'seed-test' }),
      (error) => error.code === 'LLM_MODEL_MISSING' && /config\.model/.test(error.message),
    )

    process.env.ARK_API_KEY = 'env-seed-key'
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(llmSeed, {
      baseURL: 'https://ark.example/api/v3',
      model: 'doubao-seed-test',
    })
    assert.deepEqual(ctx.llm.resolveRoute(), { provider: 'seed', model: 'doubao-seed-test' })

    await ctx.fiber.dispose()
    assert.equal(ctx.llm, undefined)
  } finally {
    if (previous === undefined) delete process.env.ARK_API_KEY
    else process.env.ARK_API_KEY = previous
  }
})
