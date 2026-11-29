/**
 * Chat trace formatter tests. They assert that saved tool calls are rendered
 * in turn order, including web_search and web_fetch, for assignment evidence.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { formatTrace } from '../scripts/chat-trace.mjs'

const user = {
  type: 'user/message',
  seq: 0,
  message: {
    id: 'u1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '查一下天气' }],
  },
}
const assistant = {
  type: 'assistant/message',
  seq: 1,
  message: {
    id: 'a1',
    role: 'assistant',
    source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
    content: [{ type: 'text', text: '我先搜索。' }],
  },
}
const searchCall = { type: 'tool/call', seq: 2, callId: 's1', name: 'web_search', args: { queries: ['示例城市天气'] } }
const searchResult = {
  type: 'tool/result',
  seq: 3,
  message: {
    id: 't1',
    role: 'tool',
    toolCallId: 's1',
    source: { kind: 'tool', callId: 's1' },
    content: [{ type: 'text', text: '1. 天气网 https://example.com/weather' }],
  },
}
const fetchCall = { type: 'tool/call', seq: 4, callId: 'f1', name: 'web_fetch', args: { url: 'https://example.com/weather' } }
const fetchResult = {
  type: 'tool/result',
  seq: 5,
  message: {
    id: 't2',
    role: 'tool',
    toolCallId: 'f1',
    source: { kind: 'tool', callId: 'f1' },
    content: [{ type: 'text', text: '<html>forecast</html>' }],
  },
}

test('trace keeps web_search before web_fetch with arguments and results', () => {
  const text = formatTrace([
    user,
    { type: 'turn/start', seq: 0, turnId: 'turn-1' },
    assistant,
    searchCall,
    searchResult,
    fetchCall,
    fetchResult,
    { type: 'turn/end', seq: 6, turnId: 'turn-1' },
  ], { full: true })

  assert.match(text, /── Turn 1 ──/)
  assert.match(text, /TOOL CALL: web_search/)
  assert.match(text, /queries/)
  assert.match(text, /TOOL RESULT: web_search \(ok\)/)
  assert.match(text, /TOOL CALL: web_fetch/)
  assert.match(text, /TOOL RESULT: web_fetch \(ok\)/)
  assert.ok(text.indexOf('web_search') < text.indexOf('web_fetch'))
})

test('trace can select one turn', () => {
  const events = [
    user,
    { type: 'turn/start', seq: 0, turnId: 'one' },
    searchCall,
    searchResult,
    { type: 'turn/end', seq: 3, turnId: 'one' },
    { ...user, seq: 4, message: { ...user.message, id: 'u2', content: [{ type: 'text', text: '第二问' }] } },
    { type: 'turn/start', seq: 5, turnId: 'two' },
    fetchCall,
    fetchResult,
    { type: 'turn/end', seq: 8, turnId: 'two' },
  ]
  const text = formatTrace(events, { turn: 2, full: true })
  assert.match(text, /第二问/)
  assert.match(text, /web_fetch/)
  assert.doesNotMatch(text, /web_search/)
})
