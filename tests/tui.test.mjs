/**
 * End-to-end TUI tests with injected TTY streams and a mock model server.
 * They exercise raw-mode keypress handling, cancellation, and terminal cleanup
 * without requiring a real terminal or credentials.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { HistoryStore } from '../lib/app/history.js'
import { runTui } from '../lib/app/index.js'
import { mountTree } from '../lib/app/mount.js'

process.env.TAVILY_API_KEY ??= 'test-key'

async function waitFor(predicate, timeoutMs = 3_000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for TUI output')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function profile(base) {
  const dir = await mkdtemp(join(tmpdir(), 'acd-tui-'))
  const configPath = join(dir, 'cordis.yml')
  const source = await readFile(new URL('../cordis.yml', import.meta.url), 'utf8')
  const libPath = new URL('../lib/', import.meta.url).pathname
  const patched = source
    .replace('baseURL: https://api.deepseek.com\n', `baseURL: ${base}\n`)
    .replaceAll("'./lib/", `'${libPath}`)
  await writeFile(configPath, patched, 'utf8')
  return { dir, configPath }
}

function tty() {
  const input = new PassThrough()
  input.isTTY = true
  input.setRawMode = () => {}
  const output = new PassThrough()
  let rendered = ''
  output.on('data', (chunk) => { rendered += chunk.toString('utf8') })
  return { input, output, rendered: () => rendered }
}

test('TUI sends a message, renders the reply, and exits cleanly', async () => {
  const server = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '你好，我是测试模型。' } }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const { dir, configPath } = await profile(base)
  process.env.DEEPSEEK_API_KEY = 'test-key'
  const ctx = new Context()
  const { input, output, rendered } = tty()

  try {
    await mountTree(ctx, configPath)
    const running = runTui(ctx, { input, output, interactive: true, width: 100, height: 30, historyDir: join(dir, 'history') })
    input.write('你好\r')
    await waitFor(() => rendered().includes('你好，我是测试模型。'))
    await waitFor(() => rendered().includes('本轮完成'))
    input.write('/exit\r')
    assert.equal(await running, 0)
    assert.match(rendered(), /\u001b\[\?1049h/)
    assert.match(rendered(), /\u001b\[\?1049l/)
    assert.match(rendered(), /\u001b\[K/, 'each frame clears its line tails')
    assert.match(rendered(), /\r\n/, 'frames use CRLF in raw mode')
    assert.match(rendered(), /\u001b\[\?25h/, 'the hardware cursor is shown for IME preedit')
    assert.match(rendered(), /\u001b\[27;5H/, 'the cursor is positioned in the input box')
  } finally {
    input.end()
    server.closeAllConnections()
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
    await new Promise((resolve) => server.close(resolve))
  }
})

test('/history opens a saved conversation without duplicating its file', async () => {
  const { dir, configPath } = await profile('http://127.0.0.1:9')
  const historyDir = join(dir, 'history')
  const store = new HistoryStore(historyDir)
  store.useSession('saved-session')
  store.append({ type: 'turn/start', seq: 0, turnId: 'saved-turn' })
  store.append({
    type: 'user/message',
    seq: 1,
    message: {
      id: 'u-saved',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '历史问题：黄仁勋最近在做什么？' }],
    },
  })
  store.append({
    type: 'assistant/message',
    seq: 2,
    message: {
      id: 'a-saved',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'text', text: '历史回答：他在发布新产品。' }],
    },
  })
  store.append({ type: 'turn/end', seq: 3, turnId: 'saved-turn' })
  await store.flush()
  const before = await store.list()
  assert.equal(before.length, 1)

  process.env.DEEPSEEK_API_KEY = 'test-key'
  const ctx = new Context()
  const { input, output, rendered } = tty()
  try {
    await mountTree(ctx, configPath)
    const running = runTui(ctx, {
      input,
      output,
      interactive: true,
      width: 100,
      height: 30,
      historyDir,
    })
    input.write('/history\r')
    await waitFor(() => rendered().includes('历史问题：黄仁勋最近在做什么？'))
    input.write('\r')
    await waitFor(() => rendered().includes('已打开历史对话'))
    assert.match(rendered(), /历史回答：他在发布新产品。/)
    input.write('/exit\r')
    assert.equal(await running, 0)

    const after = await new HistoryStore(historyDir).read(before[0].path)
    assert.equal(after.events.length, 4, 'replayed events must not be written twice')
  } finally {
    input.end()
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('arrow keys scroll the chat transcript instead of the input history', async () => {
  const { dir, configPath } = await profile('http://127.0.0.1:9')
  process.env.DEEPSEEK_API_KEY = 'test-key'
  const ctx = new Context()
  const { input, output, rendered } = tty()

  try {
    await mountTree(ctx, configPath)
    const running = runTui(ctx, { input, output, interactive: true, width: 100, height: 30, historyDir: join(dir, 'history') })
    for (let index = 0; index < 7; index++) input.write('/help\r')
    await new Promise((resolve) => setTimeout(resolve, 150))
    input.write('\x1b[A')
    await waitFor(() => rendered().includes('↑ 历史'))
    assert.match(rendered(), /↑ 历史 \d+ 行 · ↓ 返回底部/)
    input.write('/exit\r')
    assert.equal(await running, 0)
  } finally {
    input.end()
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Ctrl+C cancels an active TUI turn and keeps the prompt available', async () => {
  const requests = []
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  const server = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      requests.push(1)
      markStarted()
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '部分输出' } }] })}\n\n`)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const { dir, configPath } = await profile(base)
  process.env.DEEPSEEK_API_KEY = 'test-key'
  const ctx = new Context()
  const { input, output, rendered } = tty()

  try {
    await mountTree(ctx, configPath)
    const running = runTui(ctx, { input, output, interactive: true, width: 100, height: 30, historyDir: join(dir, 'history') })
    input.write('执行一个很长的任务\r')
    await started
    input.write('\x03')
    await waitFor(() => rendered().includes('本轮已取消'))
    input.write('/exit\r')
    assert.equal(await running, 0)
    assert.equal(requests.length, 1)
    assert.match(rendered(), /正在取消/)
  } finally {
    input.end()
    server.closeAllConnections()
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
    await new Promise((resolve) => server.close(resolve))
  }
})
