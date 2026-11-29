/**
 * Behavior tests for the tool registry and its guarded execution pipeline.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import ToolsService, { defineTool } from '../lib/core/tools/index.js'

const echo = defineTool({
  name: 'echo',
  description: 'Echo text back.',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  async execute(args) {
    return `echo: ${args.text}`
  },
})

const fakeAgent = { id: 'agent-1', sessionId: 'session-1' }

async function withTools(run) {
  const ctx = new Context()
  await ctx.plugin(ToolsService)
  try {
    return await run(ctx)
  } finally {
    await ctx.fiber.dispose()
  }
}

test('register exposes schemas and rejects duplicate names', async () => {
  await withTools((ctx) => {
    const dispose = ctx.tools.register(echo)
    assert.equal(ctx.tools.get('echo'), echo)
    assert.deepEqual(ctx.tools.schemas(), [{
      name: 'echo',
      description: 'Echo text back.',
      parameters: echo.parameters,
    }])
    assert.throws(() => ctx.tools.register(echo), (error) => error.code === 'TOOL_DUPLICATE')

    dispose()
    assert.equal(ctx.tools.get('echo'), undefined)
  })
})

test('execute normalizes values and keeps model order', async () => {
  await withTools(async (ctx) => {
    ctx.tools.register(echo)
    const results = await ctx.tools.execute(
      [
        { id: 'a', name: 'echo', args: { text: 'one' } },
        { id: 'b', name: 'echo', args: { text: 'two' } },
      ],
      { agent: fakeAgent },
    )

    assert.deepEqual(results, [
      { content: [{ type: 'text', text: 'echo: one' }], isError: false },
      { content: [{ type: 'text', text: 'echo: two' }], isError: false },
    ])
  })
})

test('unknown tools and invalid arguments become error results', async () => {
  await withTools(async (ctx) => {
    ctx.tools.register(echo)
    const [missing, invalid] = await ctx.tools.execute(
      [
        { id: 'a', name: 'nope', args: {} },
        { id: 'b', name: 'echo', args: {} },
      ],
      { agent: fakeAgent },
    )

    assert.equal(missing.isError, true)
    assert.match(missing.content[0].text, /Unknown tool/)
    assert.equal(invalid.isError, true)
    assert.match(invalid.content[0].text, /Missing required argument: text/)
  })
})

test('tool bodies that throw become error results, not rejected batches', async () => {
  await withTools(async (ctx) => {
    ctx.tools.register(defineTool({
      name: 'boom',
      description: 'Always fails.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        throw new Error('kaboom')
      },
    }))

    const [result] = await ctx.tools.execute(
      [{ id: 'a', name: 'boom', args: {} }],
      { agent: fakeAgent },
    )
    assert.equal(result.isError, true)
    assert.equal(result.content[0].text, 'kaboom')
  })
})

test('pre/execute/post waterfalls wrap the call in order', async () => {
  await withTools(async (ctx) => {
    ctx.tools.register(echo)
    const trace = []

    ctx.on('tools/pre-execute', async (call, next) => {
      trace.push(`pre:${call.id}`)
      return next()
    })
    ctx.on('tools/execute', async (call, next) => {
      trace.push(`wrap:${call.id}`)
      const result = await next()
      return { ...result, content: [...result.content, { type: 'text', text: 'wrapped' }] }
    })
    ctx.on('tools/post-execute', async (call, result, next) => {
      trace.push(`post:${call.id}`)
      return next()
    })

    const [result] = await ctx.tools.execute(
      [{ id: 'x', name: 'echo', args: { text: 'hi' } }],
      { agent: fakeAgent },
    )

    assert.deepEqual(trace, ['pre:x', 'wrap:x', 'post:x'])
    assert.deepEqual(result.content, [
      { type: 'text', text: 'echo: hi' },
      { type: 'text', text: 'wrapped' },
    ])
  })
})

test('execute honors the concurrency limit while preserving order', async () => {
  await withTools(async (ctx) => {
    let active = 0
    let peak = 0
    ctx.tools.register(defineTool({
      name: 'slow',
      description: 'Sleep briefly.',
      parameters: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] },
      async execute(args) {
        active++
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        active--
        return args.value
      },
    }))

    const calls = [1, 2, 3, 4, 5].map((value) => ({ id: `c${value}`, name: 'slow', args: { value } }))
    const results = await ctx.tools.execute(calls, { agent: fakeAgent, maxConcurrency: 2 })

    assert.deepEqual(results.map((result) => result.content[0].text), ['1', '2', '3', '4', '5'])
    assert.ok(peak <= 2, `peak concurrency was ${peak}`)
  })
})
