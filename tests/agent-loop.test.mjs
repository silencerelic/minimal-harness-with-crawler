/**
 * End-to-end behavior test for the turn driver: a scripted model calls the
 * `read` tool, receives the result, and answers. No network or credentials
 * are involved; the model adapter is a deterministic fake.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

import LlmRuntime, { createUserMessage } from '../lib/core/llm/index.js'
import SessionStore from '../lib/core/session/index.js'
import SystemPrompt from '../lib/core/system-prompt/index.js'
import ToolsService from '../lib/core/tools/index.js'
import AgentRegistry from '../lib/core/agent/index.js'
import AgentLoop from '../lib/core/agent-loop/index.js'
import FileSystem from '../lib/core/fs/index.js'
import { LocalFsProvider } from '../lib/plugins/providers/fs-local/index.js'
import { applyReadTool } from '../lib/plugins/tools/fs/index.js'

/** Deterministic adapter that replays scripted steps and records requests. */
class ScriptedAdapter {
  id = 'scripted'
  defaultModel = 'scripted-model'

  constructor(steps) {
    this.steps = [...steps]
    this.requests = []
  }

  async *stream(options) {
    this.requests.push(options)
    const step = this.steps.shift()
    if (!step) throw new Error('scripted adapter ran out of steps')
    let index = 0
    if (step.text) {
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: step.text }
      yield { type: 'block-end', index, block: { type: 'text', text: step.text } }
      index++
    }
    for (const call of step.calls ?? []) {
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
      yield { type: 'block-end', index, block: { type: 'tool-call', ...call } }
      index++
    }
    yield {
      type: 'finish',
      reason: step.calls?.length ? { kind: 'tool-calls' } : { kind: 'stop' },
    }
  }
}

function scriptedPlugin(adapter) {
  return {
    name: 'scripted-llm',
    inject: ['llm'],
    apply(ctx) {
      ctx.effect(() => ctx.llm.registerAdapter(adapter))
    },
  }
}

async function mountAgentLoop(cwd, adapter, maxSteps = 5) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(scriptedPlugin(adapter))
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: 'You are a test agent.' })
  await ctx.plugin(ToolsService)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { maxSteps })
  await ctx.plugin(FileSystem, { provider: 'local' })
  ctx.fs.registerProvider(new LocalFsProvider({ cwd, maxReadBytes: 100_000 }))
  applyReadTool(ctx, { limit: 100, maxBytes: 10_000 })
  return ctx
}

async function startTurn(ctx, text) {
  const session = ctx.sessions.create({ cwd: process.cwd() })
  ctx.sessions.append(session, {
    type: 'user/message',
    message: createUserMessage({ content: [{ type: 'text', text }] }),
  })
  const agent = await ctx.agents.create({ sessionId: session })
  return { session, agent }
}

test('a turn reads a file and answers with its contents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-loop-'))
  await writeFile(join(dir, 'note.txt'), 'hello from disk\nsecond line\n', 'utf8')

  const adapter = new ScriptedAdapter([
    {
      calls: [{ id: 'call-1', name: 'read', arguments: JSON.stringify({ path: 'note.txt' }) }],
    },
    { text: 'The file says hello from disk.' },
  ])
  const ctx = await mountAgentLoop(dir, adapter)

  try {
    const { session, agent } = await startTurn(ctx, 'What does note.txt say?')
    await ctx.agentLoop.runTurn(agent)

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
    assert.equal(toolResult.message.toolCallId, 'call-1')
    assert.deepEqual(toolResult.message.source, { kind: 'tool', callId: 'call-1' })
    assert.match(toolResult.message.content[0].text, /hello from disk/)

    const final = events.at(-2)
    assert.equal(final.type, 'assistant/message')
    assert.equal(final.message.role, 'assistant')
    assert.deepEqual(final.message.source, { kind: 'model', provider: 'scripted', model: 'scripted-model' })
    assert.deepEqual(final.message.content, [{ type: 'text', text: 'The file says hello from disk.' }])

    assert.equal(adapter.requests.length, 2)
    assert.deepEqual(
      adapter.requests[0].tools.map((tool) => tool.name),
      ['read'],
    )
    assert.match(adapter.requests[0].system, /You are a test agent\./)
    assert.match(adapter.requests[0].system, /Use read to inspect a file/)

    const second = adapter.requests[1].messages
    assert.deepEqual(second.map((message) => message.role), ['user', 'assistant', 'tool'])
    assert.match(second[2].content[0].text, /hello from disk/)

    console.log(`[demo] tool result: ${toolResult.message.content[0].text.replace(/\n/g, ' | ')}`)
    console.log(`[demo] final answer: ${final.message.content[0].text}`)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a second user message is durable input for the next turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-loop-'))
  const adapter = new ScriptedAdapter([
    { text: 'First answer.' },
    { text: 'Second answer.' },
  ])
  const ctx = await mountAgentLoop(dir, adapter)

  try {
    const { session, agent } = await startTurn(ctx, 'First question?')
    await ctx.agentLoop.runTurn(agent)
    ctx.sessions.append(session, {
      type: 'user/message',
      message: createUserMessage({ content: [{ type: 'text', text: 'Runtime note: the deadline moved.' }] }),
    })
    await ctx.agentLoop.runTurn(agent)

    const messages = ctx.sessions.deriveMessages(session)
    assert.ok(messages.some((message) => message.content.some(
      (block) => block.type === 'text' && block.text.includes('deadline moved'),
    )))
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

/** Adapter that starts a request and waits until the turn is cancelled. */
class HangingAdapter {
  id = 'hanging'
  defaultModel = 'hanging-model'
  requests = []
  started

  constructor() {
    this.started = new Promise((resolve) => { this.markStarted = resolve })
  }

  async *stream(options, signal) {
    this.requests.push(options)
    this.markStarted()
    await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('aborted'))
        return
      }
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

test('aborting the turn stops the model stream and closes the log', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-loop-'))
  const adapter = new HangingAdapter()
  const ctx = await mountAgentLoop(dir, adapter)

  try {
    const { session, agent } = await startTurn(ctx, 'Wait forever.')
    const controller = new AbortController()
    const running = ctx.agentLoop.runTurn(agent, { signal: controller.signal })
    await adapter.started
    controller.abort()

    await assert.rejects(running, (error) => error.code === 'TURN_ABORTED')
    assert.deepEqual(
      ctx.sessions.events(session).map((event) => event.type),
      ['user/message', 'turn/start', 'turn/end'],
    )
    assert.equal(adapter.requests.length, 1)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('aborting during tools records a result for every committed call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-loop-'))
  const adapter = new ScriptedAdapter([
    { calls: [{ id: 'call-slow', name: 'slow', arguments: '{}' }] },
    { text: 'This step must never run.' },
  ])
  const ctx = await mountAgentLoop(dir, adapter)
  let markToolStarted
  const toolStarted = new Promise((resolve) => { markToolStarted = resolve })
  ctx.tools.register({
    name: 'slow',
    description: 'Wait until the turn is cancelled.',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async execute(_args, exec) {
      markToolStarted()
      await new Promise((resolve, reject) => {
        if (exec.signal.aborted) {
          reject(new Error('cancelled'))
          return
        }
        exec.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
      })
      return 'unreachable'
    },
  })

  try {
    const { session, agent } = await startTurn(ctx, 'Run the slow tool.')
    const controller = new AbortController()
    const running = ctx.agentLoop.runTurn(agent, { signal: controller.signal })
    await toolStarted
    controller.abort()

    await assert.rejects(running, (error) => error.code === 'TURN_ABORTED')
    const events = ctx.sessions.events(session)
    assert.deepEqual(events.map((event) => event.type), [
      'user/message',
      'turn/start',
      'assistant/message',
      'tool/call',
      'tool/result',
      'turn/end',
    ])
    const result = events.find((event) => event.type === 'tool/result')
    assert.equal(result?.message.isError, true)
    assert.match(result.message.content[0].text, /cancelled/)
    assert.equal(adapter.requests.length, 1, 'no model request after cancellation')
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a turn stops at maxSteps and still closes the log', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-loop-'))
  const adapter = new ScriptedAdapter([
    { calls: [{ id: 'call-1', name: 'read', arguments: JSON.stringify({ path: 'note.txt' }) }] },
    { calls: [{ id: 'call-2', name: 'read', arguments: JSON.stringify({ path: 'note.txt' }) }] },
    { calls: [{ id: 'call-3', name: 'read', arguments: JSON.stringify({ path: 'note.txt' }) }] },
  ])
  const ctx = await mountAgentLoop(dir, adapter, 2)

  try {
    const { session, agent } = await startTurn(ctx, 'Loop forever.')
    await assert.rejects(
      ctx.agentLoop.runTurn(agent),
      (error) => error.code === 'TURN_STEP_LIMIT',
    )

    const events = ctx.sessions.events(session)
    assert.equal(events.at(-1).type, 'turn/end')
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
