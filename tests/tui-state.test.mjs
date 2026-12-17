/**
 * Pure state tests for the TUI: session events, tool result matching, input
 * editing, history, and session resets. No terminal is involved.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyConversationState,
  applySessionEvent,
  applyTurnOutcome,
  attachImage,
  backspaceInput,
  clearInput,
  clearText,
  createTuiState,
  historyNext,
  historyPrev,
  insertInput,
  closeHistory,
  moveHistory,
  openHistory,
  rememberInput,
  removeLastAttachment,
  scrollBy,
} from '../lib/app/tui/state.js'

const snapshot = {
  sessionId: 'session-a',
  status: 'idle',
  route: { provider: 'deepseek', model: 'deepseek-chat' },
}

const userEvent = {
  type: 'user/message',
  seq: 0,
  message: {
    id: 'u1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '抓取黄仁勋的新闻' }],
  },
}

const assistantEvent = {
  type: 'assistant/message',
  seq: 1,
  message: {
    id: 'a1',
    role: 'assistant',
    source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
    content: [{ type: 'text', text: '我先搜索一下。' }],
  },
}

const callEvent = {
  type: 'tool/call',
  seq: 2,
  callId: 'call-1',
  name: 'web_search',
  args: { query: '黄仁勋 最新消息' },
}

const resultEvent = {
  type: 'tool/result',
  seq: 3,
  message: {
    id: 't1',
    role: 'tool',
    toolCallId: 'call-1',
    source: { kind: 'tool', callId: 'call-1' },
    content: [{ type: 'text', text: '8 个来源 · 0 失败' }],
    isError: false,
  },
}

test('session events project into transcript entries and match tool results', () => {
  let state = createTuiState(snapshot)
  state = applySessionEvent(state, { type: 'turn/start', seq: 0, turnId: 'turn-1' })
  state = applySessionEvent(state, userEvent)
  state = applySessionEvent(state, assistantEvent)
  state = applySessionEvent(state, callEvent)
  state = applySessionEvent(state, resultEvent)
  state = applySessionEvent(state, { type: 'turn/end', seq: 4, turnId: 'turn-1' })

  assert.deepEqual(state.entries.map((entry) => entry.kind), ['user', 'assistant', 'tool'])
  const tool = state.entries[2]
  assert.equal(tool.name, 'web_search')
  assert.match(tool.detail, /query=黄仁勋/)
  assert.equal(tool.status, 'ok')
  assert.match(tool.summary, /8 个来源/)
  assert.match(tool.body, /8 个来源/)
  assert.equal(state.status, 'idle')
})

test('turn outcomes append success, cancellation, and failure notices', () => {
  let state = createTuiState(snapshot)
  state = applyTurnOutcome(state, { status: 'completed' })
  state = applyTurnOutcome(state, { status: 'cancelled' })
  state = applyTurnOutcome(state, { status: 'failed', error: new Error('boom') })
  assert.deepEqual(state.entries.map((entry) => entry.kind), ['notice', 'notice', 'notice'])
  assert.match(state.entries[0].text, /本轮完成/)
  assert.match(state.entries[1].text, /本轮已取消/)
  assert.match(state.entries[2].text, /boom/)
})

test('the history picker selects and closes without touching the chat', () => {
  let state = createTuiState(snapshot)
  const items = [
    { path: '/tmp/a.jsonl', sessionId: 'a', title: 'A', createdAt: '', updatedAt: '', messages: 1 },
    { path: '/tmp/b.jsonl', sessionId: 'b', title: 'B', createdAt: '', updatedAt: '', messages: 2 },
  ]
  state = openHistory(state, items)
  assert.equal(state.mode, 'history')
  assert.equal(state.historySelection, 0)
  state = moveHistory(state, 1)
  assert.equal(state.historySelection, 1)
  state = moveHistory(state, 1)
  assert.equal(state.historySelection, 1)
  state = moveHistory(state, -1)
  assert.equal(state.historySelection, 0)
  state = closeHistory(state)
  assert.equal(state.mode, 'chat')
  assert.deepEqual(state.historyItems, [])
})

test('a new session clears the transcript and scroll state', () => {
  let state = createTuiState(snapshot)
  state = applySessionEvent(state, userEvent)
  state = insertInput(state, 'draft')
  state = scrollBy(state, 3)
  state = applyConversationState(state, { ...snapshot, sessionId: 'session-b' })

  assert.deepEqual(state.entries, [])
  assert.equal(state.input, '')
  assert.equal(state.scroll, 0)
  assert.equal(state.sessionId, 'session-b')
})

test('attachments survive text clearing and clear with the input or session reset', () => {
  const image = { type: 'image', mediaType: 'image/png', data: 'AA==', name: 'photo.png' }
  let state = createTuiState(snapshot)
  state = attachImage(state, image)
  state = attachImage(state, { ...image, name: 'second.png' })
  assert.equal(state.attachments.length, 2)

  state = insertInput(state, '描述')
  state = clearText(state)
  assert.equal(state.input, '')
  assert.equal(state.attachments.length, 2)

  state = removeLastAttachment(state)
  assert.equal(state.attachments.length, 1)
  state = clearInput(state)
  assert.equal(state.attachments.length, 0)

  state = attachImage(state, image)
  state = applyConversationState(state, { ...snapshot, sessionId: 'session-b' })
  assert.equal(state.attachments.length, 0)
})

test('input editing works in code points and preserves history drafts', () => {
  let state = createTuiState(snapshot)
  state = insertInput(state, '你好')
  state = insertInput(state, '!')
  assert.equal(state.input, '你好!')
  assert.equal(state.cursor, 3)
  state = backspaceInput(state)
  assert.equal(state.input, '你好')

  state = rememberInput(state, '第一句')
  state = clearInput(state)
  state = insertInput(state, '草稿')
  state = historyPrev(state)
  assert.equal(state.input, '第一句')
  state = historyNext(state)
  assert.equal(state.input, '草稿')
})
