/**
 * Interactive launcher tests. The REPL is driven through injected streams and
 * a mock SSE model server, so no terminal or real credential is required.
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
import { runRepl } from '../lib/app/index.js'
import { mountTree } from '../lib/app/mount.js'

process.env.TAVILY_API_KEY ??= 'test-key'

/** Wait until emitted output satisfies a predicate, or fail the test. */
async function waitFor(predicate, timeoutMs = 2_000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for REPL output')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('interactive REPL keeps one session across turns and resets on /clear', async () => {
  const requests = []
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      const reply = `回复${requests.length}`
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end([
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}`,
        '',
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
        '',
        'data: [DONE]',
        '',
      ].join('\n'))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`

  const dir = await mkdtemp(join(tmpdir(), 'acd-repl-'))
  const configPath = join(dir, 'cordis.yml')
  const source = await readFile(new URL('../cordis.yml', import.meta.url), 'utf8')
  const libPath = new URL('../lib/', import.meta.url).pathname
  const patched = source
    .replace('baseURL: https://api.deepseek.com\n', `baseURL: ${base}\n`)
    .replaceAll("'./lib/", `'${libPath}`)
  assert.notEqual(patched, source, 'the profile must contain the model base URL')
  await writeFile(configPath, patched, 'utf8')

  process.env.DEEPSEEK_API_KEY = 'test-key'
  const ctx = new Context()
  const input = new PassThrough()
  const output = new PassThrough()
  let rendered = ''
  output.on('data', (chunk) => { rendered += chunk.toString('utf8') })

  try {
    await mountTree(ctx, configPath)
    const running = runRepl(ctx, { input, output, historyDir: join(dir, 'history') })
    input.write('你好\n/help\n第一轮\n/clear\n第二轮\n/exit\n')
    input.end()
    assert.equal(await running, 0)

    assert.equal(requests.length, 3)
    assert.equal(requests[0].messages.at(-1).role, 'user')
    assert.equal(requests[1].messages.length, 4)
    assert.equal(requests[1].messages[2].role, 'assistant')
    assert.equal(requests[2].messages.length, 2)
    assert.equal(requests[2].messages[1].role, 'user')

    assert.match(rendered, /\/clear\s+清空当前会话/)
    assert.match(rendered, /回复1/)
    assert.match(rendered, /回复2/)
    assert.match(rendered, /回复3/)
    assert.match(rendered, /已清空会话。/)
    assert.equal(rendered.match(/本轮完成/g)?.length, 3)
    assert.match(rendered, /deepseek\/deepseek-chat · 就绪 · 待处理 0/)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
    await new Promise((resolve) => server.close(resolve))
  }
})

test('Ctrl+C cancels the active turn and returns to the prompt', async () => {
  const requests = []
  let markModelStarted
  const modelStarted = new Promise((resolve) => { markModelStarted = resolve })
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      markModelStarted()
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '部分输出' } }] })}\n\n`)
      // Keep the stream open until the client aborts.
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`

  const dir = await mkdtemp(join(tmpdir(), 'acd-repl-cancel-'))
  const configPath = join(dir, 'cordis.yml')
  const source = await readFile(new URL('../cordis.yml', import.meta.url), 'utf8')
  const libPath = new URL('../lib/', import.meta.url).pathname
  const patched = source
    .replace('baseURL: https://api.deepseek.com\n', `baseURL: ${base}\n`)
    .replaceAll("'./lib/", `'${libPath}`)
  await writeFile(configPath, patched, 'utf8')

  process.env.DEEPSEEK_API_KEY = 'test-key'
  const ctx = new Context()
  const input = new PassThrough()
  input.isTTY = true
  input.setRawMode = () => {}
  const output = new PassThrough()
  let rendered = ''
  output.on('data', (chunk) => { rendered += chunk.toString('utf8') })

  try {
    await mountTree(ctx, configPath)
    const running = runRepl(ctx, { input, output, interactive: true, historyDir: join(dir, 'history') })
    input.write('执行一个很长的任务\n')
    await modelStarted
    input.write('\x03')

    await waitFor(() => rendered.includes('本轮已取消'))
    input.write('/exit\n')
    input.end()
    assert.equal(await running, 0)

    assert.equal(requests.length, 1)
    assert.match(rendered, /正在取消本轮…/)
    assert.match(rendered, /本轮已取消/)
    assert.doesNotMatch(rendered, /本轮完成/)
  } finally {
    server.closeAllConnections()
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
    await new Promise((resolve) => server.close(resolve))
  }
})

test('the line REPL lists and opens saved history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-repl-history-'))
  const historyDir = join(dir, 'history')
  const store = new HistoryStore(historyDir)
  store.useSession('saved-session')
  store.append({
    type: 'user/message',
    seq: 0,
    message: {
      id: 'u-saved',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '保存过的问题' }],
    },
  })
  store.append({
    type: 'assistant/message',
    seq: 1,
    message: {
      id: 'a-saved',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'text', text: '保存过的回答' }],
    },
  })
  await store.flush()
  const saved = await store.list()
  assert.equal(saved.length, 1)

  const libPath = new URL('../lib/', import.meta.url).pathname
  const configPath = join(dir, 'cordis.yml')
  const source = await readFile(new URL('../cordis.yml', import.meta.url), 'utf8')
  await writeFile(configPath, source.replaceAll("'./lib/", `'${libPath}`), 'utf8')
  process.env.DEEPSEEK_API_KEY = 'test-key'
  const ctx = new Context()
  const input = new PassThrough()
  const output = new PassThrough()
  let rendered = ''
  output.on('data', (chunk) => { rendered += chunk.toString('utf8') })

  try {
    await mountTree(ctx, configPath)
    const running = runRepl(ctx, { input, output, historyDir })
    input.write('/history\n/history 1\n/exit\n')
    input.end()
    assert.equal(await running, 0)
    assert.match(rendered, /保存过的问题/)
    assert.match(rendered, /保存过的回答/)
    assert.match(rendered, /已打开历史对话/)
    const record = await new HistoryStore(historyDir).read(saved[0].path)
    assert.equal(record.events.length, 2, 'replayed events must not be duplicated')
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
