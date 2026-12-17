/**
 * Renderer tests: fixed-size frames, CJK width, sanitization, and scrolling.
 * Frames are rendered without a TTY and asserted as plain text.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applySessionEvent,
  appendNotice,
  attachImage,
  createTuiState,
  insertInput,
  openHistory,
  scrollBy,
} from '../lib/app/tui/state.js'
import {
  displayWidth,
  inputCursorPosition,
  renderFrame,
  sanitizeText,
  wrapText,
} from '../lib/app/tui/render.js'

const snapshot = {
  sessionId: '5bb46291-337d-43f3-8c76-b57fb7eeb1d7',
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
    content: [{ type: 'text', text: '帮我抓取一下黄仁勋最近的新闻，整理成数据集' }],
  },
}

const assistantEvent = {
  type: 'assistant/message',
  seq: 1,
  message: {
    id: 'a1',
    role: 'assistant',
    source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
    content: [{ type: 'text', text: '好的，我先搜索最近的报道。' }],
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
    content: [{ type: 'text', text: '8 个来源 · 3 个域名 · 0 失败' }],
    isError: false,
  },
}

function populated() {
  let state = createTuiState(snapshot)
  state = applySessionEvent(state, userEvent)
  state = applySessionEvent(state, assistantEvent)
  state = applySessionEvent(state, callEvent)
  state = applySessionEvent(state, resultEvent)
  return insertInput(state, '继续抓取 ithome.com 的深度报道')
}

test('a populated frame contains the header, transcript, input, and status', () => {
  const frame = renderFrame(populated(), { width: 100, height: 30, color: false })
  const lines = frame.split('\n')
  assert.equal(lines.length, 30)
  assert.match(frame, /acd/)
  assert.match(frame, /deepseek\/deepseek-chat/)
  assert.match(frame, /帮我抓取一下黄仁勋最近的新闻/)
  assert.match(frame, /web_search/)
  assert.match(frame, /8 个来源/)
  assert.match(frame, /继续抓取 ithome\.com/)
  assert.match(frame, /本轮完成|就绪/)
  for (const line of lines) assert.ok(displayWidth(line) <= 100, `line too wide: ${displayWidth(line)}`)
})

test('color frames emit ANSI while plain frames do not', () => {
  const color = renderFrame(populated(), { width: 90, height: 26, color: true })
  const plain = renderFrame(populated(), { width: 90, height: 26, color: false })
  assert.match(color, /\u001b\[38;2;/)
  assert.doesNotMatch(plain, /\u001b\[/)
})

test('assistant replies render as a framed card with light Markdown', () => {
  let state = createTuiState(snapshot)
  state = applySessionEvent(state, {
    type: 'assistant/message',
    seq: 1,
    message: {
      id: 'a-md',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{
        type: 'text',
        text: '## 抓取计划\n- **第一步**：搜索\n- 第二步：跟进\n\n> 预计 10 页',
      }],
    },
  })
  const frame = renderFrame(state, { width: 90, height: 30, color: false })
  assert.match(frame, /╭─ ● 助手/)
  assert.match(frame, /▌ 抓取计划/)
  assert.match(frame, /• 第一步：搜索/)
  assert.match(frame, /▏ 预计 10 页/)
  assert.doesNotMatch(frame, /\*\*/)
  for (const line of frame.split('\n')) assert.ok(displayWidth(line) <= 90)
})

test('crawl_topic results render as aligned fields and a source list', () => {
  const text = [
    'Crawled 12 page(s) for "gta6".',
    'Dataset: data/crawl/gta6.jsonl',
    'Queries: gta6 最新消息 | GTA VI release',
    'Failures: 1',
    '',
    'Sources:',
    '1. GTA 6 release date',
    '   https://www.rockstargames.com/VI/news',
    '2. GTA VI: everything we know',
    '   https://www.ign.com/articles/gta-6',
  ].join('\n')
  let state = createTuiState(snapshot)
  state = applySessionEvent(state, {
    type: 'tool/call',
    seq: 2,
    callId: 'call-crawl',
    name: 'crawl_topic',
    args: { topic: 'gta6' },
  })
  state = applySessionEvent(state, {
    type: 'tool/result',
    seq: 3,
    message: {
      id: 't-crawl',
      role: 'tool',
      toolCallId: 'call-crawl',
      source: { kind: 'tool', callId: 'call-crawl' },
      content: [{ type: 'text', text }],
      isError: false,
    },
  })
  const frame = renderFrame(state, { width: 90, height: 34, color: false })
  assert.match(frame, /╭─ ● crawl_topic · gta6/)
  assert.match(frame, /页面\s+12 页/)
  assert.match(frame, /查询\s+gta6 最新消息 \| GTA VI release/)
  assert.match(frame, /失败\s+1/)
  assert.match(frame, /数据集\s+data\/crawl\/gta6\.jsonl/)
  assert.match(frame, /来源 · 2/)
  assert.match(frame, /1\. GTA 6 release date/)
  assert.match(frame, /https:\/\/www\.ign\.com\/articles\/gta-6/)
  for (const line of frame.split('\n')) assert.ok(displayWidth(line) <= 90)

  const narrow = renderFrame(state, { width: 60, height: 40, color: false })
  for (const line of narrow.split('\n')) {
    assert.ok(displayWidth(line) <= 60, `line too wide: ${displayWidth(line)} ${JSON.stringify(line)}`)
  }
})

test('tool output is sanitized before rendering', () => {
  let state = createTuiState(snapshot)
  state = applySessionEvent(state, callEvent)
  state = applySessionEvent(state, {
    ...resultEvent,
    message: {
      ...resultEvent.message,
      content: [{ type: 'text', text: '\u001b]0;title\u0007red\u001b[31m text\u001b[0m' }],
    },
  })
  const frame = renderFrame(state, { width: 80, height: 22, color: false })
  assert.doesNotMatch(frame, /\u001b/)
  assert.match(frame, /red/)
})

test('narrow terminals keep every line inside the frame', () => {
  const frame = renderFrame(populated(), { width: 50, height: 18, color: false })
  for (const line of frame.split('\n')) {
    assert.ok(displayWidth(line) <= 50, `line too wide: ${displayWidth(line)} ${JSON.stringify(line)}`)
  }
})

test('CJK width, wrapping, and sanitization follow terminal cells', () => {
  assert.equal(displayWidth('你好'), 4)
  assert.equal(displayWidth('hello'), 5)
  assert.deepEqual(wrapText('你好世界', 4), ['你好', '世界'])
  assert.equal(sanitizeText('\u001b[31mred\u001b[0m'), 'red')
})

test('attachment chips render above the input box without changing frame height', () => {
  let state = createTuiState(snapshot)
  state = attachImage(state, {
    type: 'image',
    mediaType: 'image/png',
    data: 'AA==',
    name: 'photo.png',
  })
  const frame = renderFrame(state, { width: 80, height: 24, color: false })
  assert.match(frame, /▣ 1 photo\.png/)
  assert.match(frame, /Backspace 移除最后一张/)
  assert.equal(frame.split('\n').length, 24)
})

test('the hardware cursor tracks the input position for IME preedit', () => {
  const empty = createTuiState(snapshot)
  assert.deepEqual(inputCursorPosition(empty, { width: 100, height: 30 }), { row: 27, col: 5 })
  const typed = insertInput(empty, '你好')
  assert.deepEqual(inputCursorPosition(typed, { width: 100, height: 30 }), { row: 27, col: 9 })
  const moved = { ...typed, cursor: 1 }
  assert.deepEqual(inputCursorPosition(moved, { width: 100, height: 30 }), { row: 27, col: 7 })
  assert.equal(inputCursorPosition({ ...typed, status: 'busy' }, { width: 100, height: 30 }), undefined)
})

test('hardware-cursor frames do not paint a fake cursor', () => {
  const state = insertInput(createTuiState(snapshot), '你好')
  const frame = renderFrame(state, { width: 80, height: 24, color: false, hardwareCursor: true })
  const inputLine = frame.split('\n').find((line) => line.includes('> 你好'))
  assert.ok(inputLine !== undefined)
  assert.doesNotMatch(inputLine, /\|/)
})

test('the history picker renders titles, times, and counts', () => {
  const state = openHistory(createTuiState(snapshot), [
    { path: '/a', sessionId: 'a', title: '黄仁勋最近的新闻', createdAt: '', updatedAt: '2026-11-16T08:45:37.000Z', messages: 12 },
    { path: '/b', sessionId: 'b', title: 'Cordis 插件模型', createdAt: '', updatedAt: '2026-11-15T14:02:00.000Z', messages: 8 },
  ])
  const frame = renderFrame(state, { width: 100, height: 30, color: false })
  assert.match(frame, /历史对话/)
  assert.match(frame, /黄仁勋最近的新闻/)
  assert.match(frame, /12 条/)
  assert.match(frame, /Enter 打开/)
  for (const line of frame.split('\n')) assert.ok(displayWidth(line) <= 100)
})

test('an empty transcript shows a starting hint', () => {
  const frame = renderFrame(createTuiState(snapshot), { width: 80, height: 22, color: false })
  assert.match(frame, /输入消息开始对话/)
})

test('scrolling moves the transcript window', () => {
  let state = createTuiState(snapshot)
  for (let index = 0; index < 30; index++) state = appendNotice(state, `notice-${index}`)
  const bottom = renderFrame(state, { width: 80, height: 20, color: false })
  const up = renderFrame(scrollBy(state, 20), { width: 80, height: 20, color: false })
  assert.match(bottom, /notice-29/)
  assert.notEqual(bottom, up)
})
