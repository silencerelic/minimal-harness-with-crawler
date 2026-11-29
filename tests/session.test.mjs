/**
 * Behavior tests for the append-only session log and its message projection.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '../lib/core/llm/index.js'
import SessionStore from '../lib/core/session/index.js'

async function withSession(run) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  try {
    return await run(ctx)
  } finally {
    await ctx.fiber.dispose()
  }
}

test('append assigns sequence numbers and preserves insertion order', async () => {
  await withSession((ctx) => {
    const session = ctx.sessions.create({ cwd: '/tmp/work' })
    ctx.sessions.append(session, { type: 'turn/start', turnId: 'turn-1' })
    ctx.sessions.append(session, {
      type: 'user/message',
      message: createUserMessage({ content: [{ type: 'text', text: 'hello' }] }),
    })
    ctx.sessions.append(session, { type: 'turn/end', turnId: 'turn-1' })

    const events = ctx.sessions.events(session)
    assert.deepEqual(events.map((event) => event.type), ['turn/start', 'user/message', 'turn/end'])
    assert.deepEqual(events.map((event) => event.seq), [0, 1, 2])
    assert.deepEqual(ctx.sessions.meta(session), { cwd: '/tmp/work' })
  })
})

test('events() returns a snapshot, not the live log', async () => {
  await withSession((ctx) => {
    const session = ctx.sessions.create()
    const snapshot = ctx.sessions.events(session)
    ctx.sessions.append(session, {
      type: 'user/message',
      message: createUserMessage({ content: [{ type: 'text', text: 'later' }] }),
    })

    assert.equal(snapshot.length, 0)
    assert.equal(ctx.sessions.events(session).length, 1)
  })
})

test('session/event observers see every committed event', async () => {
  await withSession((ctx) => {
    const session = ctx.sessions.create()
    const seen = []
    ctx.on('session/event', (id, event) => seen.push([id, event.type]))

    ctx.sessions.append(session, {
      type: 'user/message',
      message: createUserMessage({ content: [{ type: 'text', text: 'hi' }] }),
    })
    assert.deepEqual(seen, [[session, 'user/message']])
  })
})

test('deriveMessages projects identified user, assistant, and tool messages', async () => {
  await withSession((ctx) => {
    const session = ctx.sessions.create()
    ctx.sessions.append(session, { type: 'turn/start', turnId: 't1' })
    ctx.sessions.append(session, {
      type: 'user/message',
      message: createUserMessage({ content: [{ type: 'text', text: 'read note.txt' }] }),
    })
    ctx.sessions.append(session, {
      type: 'assistant/message',
      message: createAssistantMessage({
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"note.txt"}' },
        ],
        provider: 'scripted',
        model: 'scripted-model',
      }),
    })
    ctx.sessions.append(session, {
      type: 'tool/call',
      callId: 'call-1',
      name: 'read',
      args: { path: 'note.txt' },
    })
    ctx.sessions.append(session, {
      type: 'tool/result',
      message: createToolResultMessage({
        callId: 'call-1',
        content: [{ type: 'text', text: 'hello' }],
        isError: false,
      }),
    })
    ctx.sessions.append(session, {
      type: 'assistant/message',
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'The file says hello.' }],
        provider: 'scripted',
        model: 'scripted-model',
      }),
    })
    ctx.sessions.append(session, { type: 'turn/end', turnId: 't1' })

    const messages = ctx.sessions.deriveMessages(session)
    assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant'])
    assert.ok(messages.every((message) => typeof message.id === 'string' && message.id.length > 0))
    assert.deepEqual(messages[0].source, { kind: 'user' })
    assert.deepEqual(messages[1].source, { kind: 'model', provider: 'scripted', model: 'scripted-model' })
    assert.deepEqual(messages[1].content, [
      { type: 'text', text: 'Checking.' },
      { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"note.txt"}' },
    ])
    assert.equal(messages[2].toolCallId, 'call-1')
    assert.deepEqual(messages[2].source, { kind: 'tool', callId: 'call-1' })
    assert.deepEqual(messages[2].content, [{ type: 'text', text: 'hello' }])
    assert.deepEqual(messages[3].content, [{ type: 'text', text: 'The file says hello.' }])

    const projectedAgain = ctx.sessions.deriveMessages(session)
    assert.deepEqual(
      projectedAgain.map((message) => message.id),
      messages.map((message) => message.id),
    )
  })
})

test('unknown sessions fail with a stable error code', async () => {
  await withSession((ctx) => {
    assert.throws(
      () => ctx.sessions.events('missing-session'),
      (error) => error.code === 'SESSION_NOT_FOUND',
    )
  })
})
