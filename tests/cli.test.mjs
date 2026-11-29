/**
 * Tests for the `acd` launcher's argument parsing and early failure paths.
 * Full boot requires a real credential and network, so it is exercised by the
 * provider and agent-loop tests instead.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_CRAWL_CONFIG_PATH,
  main,
  parseArgs,
} from '../lib/app/index.js'

test('parseArgs resolves defaults, flags, and positional text', () => {
  assert.deepEqual(parseArgs([]), { configPath: DEFAULT_CONFIG_PATH })
  assert.deepEqual(parseArgs(['--config', 'custom.yml', 'summarize', 'this']), {
    configPath: 'custom.yml',
    prompt: 'summarize this',
  })
  assert.deepEqual(parseArgs(['--prompt', 'hello']), {
    configPath: DEFAULT_CONFIG_PATH,
    prompt: 'hello',
  })
  assert.deepEqual(parseArgs(['-h']), { configPath: DEFAULT_CONFIG_PATH, help: true })
  assert.deepEqual(parseArgs(['--plain']), { configPath: DEFAULT_CONFIG_PATH, plain: true })
  assert.deepEqual(parseArgs(['--preset', 'chat.seed']), {
    configPath: DEFAULT_CONFIG_PATH,
    preset: 'chat.seed',
  })
  assert.deepEqual(parseArgs(['--list-presets']), {
    configPath: DEFAULT_CONFIG_PATH,
    listPresets: true,
  })
})

test('parseArgs rejects unknown options and missing values', () => {
  assert.throws(() => parseArgs(['--wat']), (error) => error.code === 'CLI_INVALID_ARGS')
  assert.throws(() => parseArgs(['--config']), (error) => error.code === 'CLI_INVALID_ARGS')
  assert.throws(() => parseArgs(['--prompt']), (error) => error.code === 'CLI_INVALID_ARGS')
  assert.throws(() => parseArgs(['crawl', '--plain', 'topic']), (error) => error.code === 'CLI_INVALID_ARGS')
  assert.throws(
    () => parseArgs(['--preset', 'chat.seed', '--config', 'x.yml']),
    (error) => error.code === 'CLI_INVALID_ARGS',
  )
})

test('parseArgs selects the crawl command and its profile', () => {
  assert.deepEqual(parseArgs(['crawl']), { configPath: DEFAULT_CRAWL_CONFIG_PATH })
  assert.deepEqual(parseArgs(['crawl', 'cordis']), {
    configPath: DEFAULT_CRAWL_CONFIG_PATH,
    crawl: 'cordis',
  })
  assert.deepEqual(parseArgs(['crawl', '--config', 'custom.yml', 'cordis', 'agents']), {
    configPath: 'custom.yml',
    crawl: 'cordis agents',
  })
  assert.deepEqual(parseArgs(['crawl', '-h']), {
    configPath: DEFAULT_CRAWL_CONFIG_PATH,
    help: true,
  })
  assert.deepEqual(
    parseArgs(['crawl', 'cordis', '--site', 'ithome.com', '--max-pages', '30']),
    {
      configPath: DEFAULT_CRAWL_CONFIG_PATH,
      crawl: 'cordis',
      site: 'ithome.com',
      maxPages: 30,
    },
  )
  assert.throws(
    () => parseArgs(['crawl', '--prompt', 'cordis']),
    (error) => error.code === 'CLI_INVALID_ARGS',
  )
  assert.throws(
    () => parseArgs(['--site', 'ithome.com', 'cordis']),
    (error) => error.code === 'CLI_INVALID_ARGS',
  )
  assert.throws(
    () => parseArgs(['--max-pages', '10', 'cordis']),
    (error) => error.code === 'CLI_INVALID_ARGS',
  )
  assert.throws(
    () => parseArgs(['crawl', '--site']),
    (error) => error.code === 'CLI_INVALID_ARGS',
  )
  assert.throws(
    () => parseArgs(['crawl', '--site', '  ', 'cordis']),
    (error) => error.code === 'CLI_INVALID_ARGS',
  )
  assert.throws(
    () => parseArgs(['crawl', '--max-pages', '0', 'cordis']),
    (error) => error.code === 'CLI_INVALID_ARGS',
  )
})

test('--help exits successfully without booting', async () => {
  assert.equal(await main(['--help']), 0)
})

test('a missing config file fails before any plugin loads', async () => {
  await assert.rejects(
    main(['--config', '/definitely/not/here.yml', '--prompt', 'hi']),
    (error) => error.code === 'CLI_CONFIG_READ',
  )
})

test('acd boots the real tree, runs a tool turn, and prints the transcript', async () => {
  const bodies = []
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (bodies.length === 1) {
        response.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"README.md\\"}"}}]}}]}\n\n')
        response.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
      } else {
        response.write('data: {"choices":[{"delta":{"content":"README read successfully."}}]}\n\n')
        response.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
      }
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`

  const dir = await mkdtemp(join(tmpdir(), 'acd-cli-'))
  const configPath = join(dir, 'cordis.yml')
  const source = await readFile(new URL('../cordis.yml', import.meta.url), 'utf8')
  const libPath = new URL('../lib/', import.meta.url).pathname
  const patched = source
    .replace('baseURL: https://api.deepseek.com\n', `baseURL: ${base}\n`)
    .replaceAll("'./lib/", `'${libPath}`)
  assert.notEqual(patched, source, 'the profile must contain the model base URL')
  await writeFile(configPath, patched, 'utf8')

  process.env.DEEPSEEK_API_KEY = 'test-key'
  process.env.TAVILY_API_KEY = 'test-key'
  try {
    const code = await main(['--config', configPath, '--prompt', 'What is in the README?'])
    assert.equal(code, 0)
    assert.equal(bodies.length, 2)
    assert.equal(bodies[0].messages.at(-1).role, 'user')
    assert.ok(bodies[0].tools.some((tool) => tool.function.name === 'read'))
    assert.ok(bodies[1].messages.some((message) => message.role === 'tool'
      && message.content.includes('agent-crawler-demo')))
  } finally {
    await rm(dir, { recursive: true, force: true })
    await new Promise((resolve) => server.close(resolve))
  }
})

test('acd crawl runs a model-free crawl against the crawl profile', async () => {
  const requests = []
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    requests.push(url.pathname)
    if (url.pathname === '/web/search') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        web: {
          results: [
            { url: `${base}/page-a`, title: 'Page A', description: 'Alpha snippet' },
            { url: `${base}/page-b`, title: 'Page B', description: 'Bravo snippet' },
            { url: 'http://external.invalid/page-c', title: 'Page C', description: 'Outside site' },
          ],
        },
      }))
      return
    }
    if (url.pathname === '/page-a' || url.pathname === '/page-b') {
      const title = url.pathname === '/page-a' ? 'Alpha' : 'Bravo'
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(
        `<html><head><title>${title}</title></head><body>`
        + `<p>${title} body ${'lorem ipsum '.repeat(40)}</p>`
        + '</body></html>',
      )
      return
    }
    response.writeHead(404)
    response.end('nope')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`

  const dir = await mkdtemp(join(tmpdir(), 'acd-crawl-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'acd-crawl-data-'))
  const configPath = join(dir, 'cordis.crawl.yml')
  const source = await readFile(new URL('../cordis.crawl.yml', import.meta.url), 'utf8')
  const libPath = new URL('../lib/', import.meta.url).pathname
  const patched = source
    .replace('baseURL: https://api.search.brave.com/res/v1', `baseURL: ${base}`)
    .replaceAll("'./lib/", `'${libPath}`)
    .replace('    outputDir: data', `    outputDir: ${dataDir}`)
    .replace('    perHostDelayMs: 1000', '    perHostDelayMs: 0')
    .replace('    maxPages: 40', '    maxPages: 5')
    .replace('    maxDepth: 1', '    maxDepth: 0')
    .replace('    concurrency: 4', '    concurrency: 2')
  assert.notEqual(patched, source, 'the crawl profile must contain the Brave base URL')
  await writeFile(configPath, patched, 'utf8')

  process.env.BRAVE_SEARCH_API_KEY = 'test-key'
  try {
    assert.equal(await main([
      'crawl',
      '--config', configPath,
      '--site', '127.0.0.1',
      '--max-pages', '2',
      'cordis agents',
    ]), 0)

    const files = (await readdir(dataDir)).filter((name) => name.endsWith('.jsonl'))
    assert.equal(files.length, 1)
    const records = (await readFile(join(dataDir, files[0]), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(records.length, 2)
    assert.deepEqual(records.map((record) => record.title).sort(), ['Alpha', 'Bravo'])
    assert.ok(records.every((record) => record.type === 'document'))
    assert.ok(requests.some((path) => path === '/web/search'))
    assert.ok(requests.includes('/page-a') && requests.includes('/page-b'))
    assert.ok(!requests.includes('/page-c'), 'sources outside --site must not be fetched')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
    await new Promise((resolve) => server.close(resolve))
  }
})

test('acd crawl without a topic prints usage', async () => {
  assert.equal(await main(['crawl']), 2)
})

test('acd fails loud when the mounted profile lacks the services it needs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acd-bare-'))
  const libPath = new URL('../lib/', import.meta.url).pathname
  const configPath = join(dir, 'bare.yml')
  await writeFile(configPath, `- id: web\n  name: '${libPath}core/web/index.js'\n`, 'utf8')

  try {
    await assert.rejects(
      main(['crawl', '--config', configPath, 'cordis']),
      (error) => error.code === 'CLI_MISSING_SERVICE',
    )
    await assert.rejects(
      main(['--config', configPath, 'hello']),
      (error) => error.code === 'CLI_MISSING_SERVICE',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
