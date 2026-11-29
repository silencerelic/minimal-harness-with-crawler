/**
 * Chat history persistence tests: one JSONL file per conversation, title and
 * message counts for the picker, replayable events, and invalid-file handling.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HistoryStore } from '../lib/app/history.js'

const user = {
  type: 'user/message',
  seq: 0,
  message: {
    id: 'u1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '抓取黄仁勋的新闻' }],
  },
}

const assistant = {
  type: 'assistant/message',
  seq: 1,
  message: {
    id: 'a1',
    role: 'assistant',
    source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
    content: [{ type: 'text', text: '我先搜索一下。' }],
  },
}

const call = { type: 'tool/call', seq: 2, callId: 'call-1', name: 'web_search', args: { query: '黄仁勋' } }
const result = {
  type: 'tool/result',
  seq: 3,
  message: {
    id: 't1',
    role: 'tool',
    toolCallId: 'call-1',
    source: { kind: 'tool', callId: 'call-1' },
    content: [{ type: 'text', text: '8 个来源' }],
    isError: false,
  },
}

test('history files round-trip events and summarize the conversation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-history-'))
  const store = new HistoryStore(dir)
  store.useSession('session-a')
  store.append({ type: 'turn/start', seq: 0, turnId: 'turn-1' })
  store.append({ ...user, seq: 1 })
  store.append({ ...assistant, seq: 2 })
  store.append({ ...call, seq: 3 })
  store.append({ ...result, seq: 4 })
  store.append({ type: 'turn/end', seq: 5, turnId: 'turn-1' })
  await store.flush()

  try {
    const list = await store.list()
    assert.equal(list.length, 1)
    assert.equal(list[0].title, '抓取黄仁勋的新闻')
    assert.equal(list[0].messages, 2)
    assert.equal(list[0].sessionId, 'session-a')
    assert.match(list[0].path, /\.jsonl$/)

    const record = await store.read(list[0].path)
    assert.deepEqual(record.events.map((event) => event.type), [
      'turn/start',
      'user/message',
      'assistant/message',
      'tool/call',
      'tool/result',
      'turn/end',
    ])
    assert.equal(record.messages, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a new session gets a new file and suspended events are not written', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-history-'))
  const store = new HistoryStore(dir)
  store.useSession('session-a')
  store.append(user)
  await store.flush()
  const first = await store.list()
  assert.equal(first.length, 1)

  store.suspend()
  store.append({ ...user, seq: 1, message: { ...user.message, id: 'u2' } })
  await store.flush()
  assert.equal((await store.read(first[0].path)).events.length, 1)
  store.resume()

  store.useSession('session-b')
  store.append({ ...user, seq: 0, message: { ...user.message, id: 'u3' } })
  await store.flush()
  const list = await store.list()
  assert.equal(list.length, 2)
  assert.ok(list.some((item) => item.sessionId === 'session-b'))

  try {
    // keep the temp directory cleanup below
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('malformed history files fail with a stable code', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-history-'))
  const file = join(dir, 'bad.jsonl')
  await writeFile(file, [
    JSON.stringify({ type: 'acd/history', version: 1, sessionId: 's', createdAt: '2026-01-01T00:00:00.000Z' }),
    JSON.stringify({ type: 'user/message', seq: 0 }),
    '',
  ].join('\n'), 'utf8')
  const store = new HistoryStore(dir)
  try {
    await assert.rejects(store.read(file), (error) => error.code === 'HISTORY_INVALID_FILE')
    assert.deepEqual(await store.list(), [])
    const raw = await readFile(file, 'utf8')
    assert.match(raw, /acd\/history/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
