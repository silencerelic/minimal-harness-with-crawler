/**
 * Harness-Bench runner tests. They exercise the executable contract, attachment
 * download, image wire shape, JSONL trace, and the single-JSON stdout protocol
 * against local mock servers.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'
import yaml from 'js-yaml'
import { BENCH_PROFILE, runBench as runBenchTask } from '../lib/app/bench.js'

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlC8AAAAASUVORK5CYII='

async function startServer(handler, tls) {
  const server = tls === undefined ? createServer(handler) : createHttpsServer(tls, handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    base: `http${tls === undefined ? '' : 's'}://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}

function complete(response, message, finish_reason = 'stop') {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ choices: [{ message, finish_reason }] }))
}

function parseSubmission(stdout) {
  const match = stdout.trimEnd().match(/^<hb_result>([^\n]*)<\/hb_result>$/)
  assert.ok(match, 'stdout must contain one hb_result marker')
  return JSON.parse(match[1])
}

function countRecords(result) {
  return Array.from(result.matchAll(/^Count evidence: (.+)$/gm), match => JSON.parse(match[1]))
}

async function readTrace(path) {
  const text = await readFile(path, 'utf8')
  const trimmed = text.trim()
  return trimmed.length === 0 ? [] : trimmed.split('\n').map((line) => JSON.parse(line))
}

function runBench(argv, env = {}, cwd = process.cwd(), nodeArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, resolvePath('bin/acd-bench.js'), ...argv], {
      cwd,
      env: {
        ...process.env,
        ACD_BENCH_LOAD_ENV: '0',
        DEEPSEEK_API_KEY: '',
        TAVILY_API_KEY: 'test-tavily',
        SERPER_API_KEY: 'test-serper',
        FIRECRAWL_API_KEY: 'test-firecrawl',
        ...env,
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

test('acd-bench rejects anything other than the fixed six-argument contract', async () => {
  const result = await runBench([])
  assert.equal(result.code, 2)
  assert.match(result.stderr, /acd-bench --baseurl <模型地址> --key <临时凭据> prompt/)
  assert.equal(result.stdout, '')
})

test('acd-bench stops slow research and reserves a tool-free answer from available evidence', async (t) => {
  const requests = []
  let pendingFetch
  const model = await startServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push(body)
      if (requests.length === 1) {
        // Keep the second request pending while the research deadline approaches.
        complete(response, {
          content: null,
          tool_calls: [{
            id: 'file-1',
            type: 'function',
            function: { name: 'read', arguments: '{"path":"README.md"}' },
          }],
        }, 'tool_calls')
      } else if (requests.length === 2) {
        pendingFetch = response
      } else {
        complete(response, { content: 'agent-crawler-demo' })
      }
    })
  })
  t.after(async () => {
    pendingFetch?.destroy()
    await model.close()
  })
  const cwd = await mkdtemp(join(tmpdir(), 'acd-bench-deadline-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const networkLog = join(cwd, 'network.jsonl')
  const prompt = 'Read the README and return only the project name.'
  const result = await runBench([
    '--baseurl', model.base, '--key', 'temporary-test-key', 'prompt', prompt,
  ], { ACD_BENCH_RESEARCH_MS: '1500', ACD_BENCH_TASK_MS: '6000', ACD_BENCH_NETWORK_LOG: networkLog })
  assert.equal(result.code, 0, result.stderr)
  const submission = parseSubmission(result.stdout)
  t.after(() => rm(dirname(submission.trace), { recursive: true, force: true }))
  assert.equal(submission.answer, 'agent-crawler-demo')
  assert.equal(requests.length, 3)
  for (const request of requests) {
    const system = request.messages.find((message) => message.role === 'system')
    assert.match(system.content, /Match evidence to the requested subject, facts, units and time boundaries/)
    assert.match(system.content, /evidence gaps\s+that could change the answer/)
    assert.match(system.content, /Answer within the requested scope/)
    assert.doesNotMatch(system.content, /one direct sentence|records of intervening changes/)
    for (const field of ['temperature', 'max_tokens', 'reasoning_effort']) assert.equal(Object.hasOwn(request, field), false)
  }
  assert.ok(requests[1].tools.length > 0)
  assert.equal(requests[2].tools, undefined)
  assert.equal(requests[2].messages.find((message) => message.role === 'user').content, prompt)
  assert.match(requests[2].messages.at(-1).content, /Include citations only if the format permits them/)
  assert.doesNotMatch(requests[2].messages.at(-1).content, /cutoff|historical count/)
  assert.ok(requests[2].messages.some((message) => message.role === 'tool' && /agent-crawler-demo/.test(message.content)))
  const trace = await readTrace(submission.trace)
  assert.equal(trace.at(-1).content, submission.answer)
  assert.equal(trace.findLast((row) => row.role === 'user').content, requests[2].messages.at(-1).content)
  const network = await readTrace(networkLog)
  assert.ok(network.some((event) => event.event === 'error' && event.reason === 'TimeoutError'))
})

test('a Bench profile applies generation settings to the matching model request phase', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body)
    requests.push(request)
    const message = requests.length === 1 ? {
      content: null,
      tool_calls: [{ id: 'read-one', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }],
    } : { content: 'agent-crawler-demo' }
    return Response.json({ choices: [{ message, finish_reason: requests.length === 1 ? 'tool_calls' : 'stop' }] })
  })
  const dir = await mkdtemp(join(tmpdir(), 'acd-generation-'))
  const profilePath = join(dir, 'profile.yml')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profile = yaml.load(await readFile(BENCH_PROFILE, 'utf8'))
  const byId = id => profile.find(row => row.id === id).config
  for (const provider of ['web-search-tavily', 'web-search-serper', 'web-fetch-firecrawl']) {
    byId(provider).apiKey = 'test'
  }
  Object.assign(byId('llm-deepseek'), {
    temperature: 0.5,
    maxTokens: 1200,
    research: { reasoningEffort: 'high' },
    final: { temperature: 0, maxTokens: 300 },
  })
  byId('agent-loop').maxSteps = 2
  await writeFile(profilePath, yaml.dump(profile))

  const result = await runBenchTask({
    baseURL: 'https://model.example', key: 'test-model-key', prompt: 'Read the README and give the project name.',
  }, { profilePath })
  t.after(() => rm(dirname(result.trace), { recursive: true, force: true }))
  assert.equal(result.status, 'ok', result.answer)
  assert.equal(requests.length, 2)
  const [research, final] = requests
  assert.ok(research.tools.length > 0)
  assert.equal(research.temperature, 0.5)
  assert.equal(research.max_tokens, 1200)
  assert.equal(research.reasoning_effort, 'high')
  assert.equal(final.tools, undefined)
  assert.equal(final.temperature, 0)
  assert.equal(final.max_tokens, 300)
  assert.equal(Object.hasOwn(final, 'reasoning_effort'), false)
})

test('Bench reads an embedded source image from the cached document and records its tool provenance', async t => {
  const url = 'https://example.org/experiment.ipynb'
  const notebook = {
    nbformat: 4,
    cells: [{ cell_type: 'code', source: ['plot(values)'], outputs: [
      { output_type: 'display_data', data: { 'image/png': PNG_BASE64 } },
    ] }],
  }
  const requests = []
  let fetches = 0
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (String(input).endsWith('/scrape')) {
      fetches++
      assert.equal(JSON.parse(init.body).url, url)
      return Response.json({ success: true, data: { html: `<pre>${JSON.stringify(notebook)}</pre>` } })
    }
    const request = JSON.parse(init.body)
    requests.push(request)
    const step = requests.length
    const message = step === 3 ? { content: '图表已读取。' } : {
      content: null,
      tool_calls: [{ id: `fetch-${step}`, type: 'function', function: {
        name: 'web_fetch', arguments: JSON.stringify(step === 1 ? { url } : { url, image: 1 }),
      } }],
    }
    return Response.json({ choices: [{ message, finish_reason: step === 3 ? 'stop' : 'tool_calls' }] })
  })
  const dir = await mkdtemp(join(tmpdir(), 'acd-bench-web-image-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profilePath = join(dir, 'profile.yml')
  const profile = yaml.load(await readFile(BENCH_PROFILE, 'utf8'))
  for (const id of ['web-search-tavily', 'web-search-serper', 'web-fetch-firecrawl']) {
    profile.find(row => row.id === id).config.apiKey = 'test'
  }
  await writeFile(profilePath, yaml.dump(profile))
  const result = await runBenchTask({
    baseURL: 'https://model.example', key: 'test-model-key', prompt: 'Check the figure in the source.',
  }, { profilePath })
  t.after(() => rm(dirname(result.trace), { recursive: true, force: true }))
  assert.equal(result.status, 'ok', result.answer)
  assert.equal(fetches, 1)
  const messages = requests[2].messages
  assert.equal(messages.at(-2).tool_call_id, 'fetch-2')
  assert.equal(messages.at(-1).content[1].image_url.url, `data:image/png;base64,${PNG_BASE64}`)
  const trace = await readTrace(result.trace)
  const reads = trace.filter(row => row.name === 'web_fetch')
  assert.equal(reads.length, 2)
  assert.match(reads[0].result, /Image 1 .*cells/)
  assert.match(reads[1].result, /Image 1 from.*\[图片:/s)
  assert.doesNotMatch(JSON.stringify(trace), /iVBORw0KGgo/)
})

test('acd-bench exits with a valid trace when the final model request also stalls', async (t) => {
  const model = await startServer((request) => request.resume())
  t.after(model.close)
  const result = await runBench([
    '--baseurl', model.base, '--key', 'temporary-test-key', 'prompt', 'Answer before the deadline.',
  ], { ACD_BENCH_RESEARCH_MS: '1000', ACD_BENCH_TASK_MS: '2000' })
  assert.equal(result.code, 1)
  const submission = parseSubmission(result.stdout)
  t.after(() => rm(dirname(submission.trace), { recursive: true, force: true }))
  const trace = await readTrace(submission.trace)
  assert.equal(trace[0].content, 'Answer before the deadline.')
  assert.match(trace.at(-1).content, /Research time has ended/)
})

test('acd-bench accepts an answer from a model request that finishes just after research ends', async (t) => {
  const requests = []
  const model = await startServer((request, response) => {
    request.resume()
    request.on('end', () => {
      requests.push(request.url)
      setTimeout(() => complete(response, { content: 'Finished the existing request.' }), 1800)
    })
  })
  t.after(model.close)
  const result = await runBench([
    '--baseurl', model.base, '--key', 'temporary-test-key', 'prompt', 'Answer without tools.',
  ], { ACD_BENCH_RESEARCH_MS: '1500', ACD_BENCH_TASK_MS: '6000' })
  assert.equal(result.code, 0, result.stderr)
  const submission = parseSubmission(result.stdout)
  t.after(() => rm(dirname(submission.trace), { recursive: true, force: true }))
  assert.equal(submission.answer, 'Finished the existing request.')
  assert.deepEqual(requests, ['/chat/completions'])
})

test('acd-bench proxies fused search and readable Firecrawl results without reconnecting cancelled requests', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'acd-bench-ca-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const keyPath = join(cwd, 'test.key')
  const certPath = join(cwd, 'test.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:google.serper.dev,DNS:api.tavily.com,DNS:api.firecrawl.dev',
    '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'ignore' })
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)])
  let modelCalls = 0
  let tunnelsBeforeTimeout
  let pageCalls = 0
  const searchCalls = []
  const sharedSource = 'https://example.com/docs/articles'
  let observedSearch
  let observedPage
  const pageHtml = '<meta property="article:published_time" content="2026-02-03">' +
    '<article><h1>Cordis release notes</h1><p>截至2026年1月31日，Cordis: 回答总数为 37</p>' +
    '<time datetime="2026-02-01T00:15+08:00">Feb 1</time><table><tr><td>4.0</td><td>24.9</td></tr></table></article>'
  const model = await startServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (request.url === '/v2/scrape') {
        pageCalls++
        assert.equal(request.headers.host, 'api.firecrawl.dev')
        assert.equal(request.headers.authorization, 'Bearer test-firecrawl')
        assert.equal(body.url, sharedSource)
        assert.deepEqual(body.formats, ['html'])
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ success: true, data: { html: pageHtml, metadata: { statusCode: 200 } } }))
        return
      }
      if (request.url === '/search') {
        response.writeHead(200, { 'content-type': 'application/json' })
        if (request.headers.host === 'api.tavily.com') {
          searchCalls.push('tavily')
          assert.equal(request.headers.authorization, 'Bearer test-tavily')
          assert.equal(body.query, 'Cordis documentation')
          response.end(JSON.stringify({
            results: [{ url: sharedSource, title: 'Cordis documentation', content: 'Closing count 37。Cordis: 文章总数 32,789', published_date: '2026-01-31' }],
          }))
        } else {
          searchCalls.push('serper')
          assert.equal(request.headers['x-api-key'], 'test-serper')
          assert.equal(body.q, 'Cordis documentation')
          response.end(JSON.stringify({
            organic: [{ link: sharedSource, title: 'Cordis documentation', snippet: 'Closing count 42', date: 'Feb 2, 2026' }],
          }))
        }
        return
      }
      assert.equal(request.url, '/chat/completions')
      assert.equal(request.headers.authorization, 'Bearer temporary-test-key')
      assert.equal(body.stream, false)
      const system = body.messages.find(message => message.role === 'system').content
      assert.match(system, /2026-01-31 .next day 2026-02-01/)
      assert.match(system, /complete records of intervening changes/)
      assert.match(system, /Keep unsupported dates unknown/)
      assert.doesNotMatch(system, /32789|32,789|页面显示/)
      assert.match(system, /preserve the observed precision and qualify the date/)
      if (++modelCalls === 1) {
        complete(response, {
          content: null,
          tool_calls: [{
            id: 'search-1',
            type: 'function',
            function: {
              name: 'web_search',
              arguments: JSON.stringify({ queries: ['Cordis documentation'] }),
            },
          }],
        }, 'tool_calls')
      } else if (modelCalls === 2) {
        const result = body.messages.at(-1).content
        assert.equal(result.split('\n').filter(line => line.trim() === sharedSource).length, 1)
        observedSearch = result
        assert.match(result, /fetchedAt .*tavily .*Z, serper .*Z/)
        assert.match(result, /tavily date label: 2026-01-31\]\s+Closing count 37/)
        assert.match(result, /serper date label: Feb 2, 2026\]\s+Closing count 42/)
        complete(response, {
          content: null,
          tool_calls: [{
            id: 'fetch-1',
            type: 'function',
            function: { name: 'web_fetch', arguments: JSON.stringify({ url: sharedSource }) },
          }],
        }, 'tool_calls')
      } else {
        const result = body.messages.findLast((message) => message.role === 'tool').content
        assert.match(result, /https:\/\/example\.com\/docs\/articles \(HTTP 200\)/)
        assert.match(result, /Title: Cordis release notes/)
        assert.match(result, /Published: 2026-02-03/)
        assert.ok(result.includes('Feb 1 [datetime=2026-02-01T00:15+08:00]'))
        assert.match(result, /4\.0 \| 24\.9/)
        assert.doesNotMatch(result, /<(article|table|td)\b/)
        if (modelCalls === 3) {
          observedPage = result
          // Hold the research request open until the deadline cancels it.
          tunnelsBeforeTimeout = connections.length
          return
        }
        assert.equal(body.tools, undefined)
        assert.equal(result, observedPage)
        assert.doesNotMatch(body.messages.at(-1).content, /cutoff|historical count/)
        assert.equal(body.messages.find(message => message.role === 'tool').content, observedSearch)
        complete(response, { content: 'proxied' })
      }
    })
  }, { key, cert })
  t.after(model.close)
  const proxy = createServer()
  const connections = []
  const expectedHosts = [
    new URL(model.base).host, 'api.tavily.com:443', 'google.serper.dev:443', 'api.firecrawl.dev:443',
  ].sort()
  const sockets = new Set()
  proxy.on('connect', (request, client, head) => {
    connections.push({ url: request.url, auth: request.headers['proxy-authorization'] })
    if (!expectedHosts.includes(request.url)) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    const upstream = connect(Number(new URL(model.base).port), '127.0.0.1')
    for (const socket of [upstream, client]) {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => socket.destroy())
    }
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      upstream.pipe(client).pipe(upstream)
    })
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => proxy.close(resolve))
  })
  const proxyURL = `http://test-user:test-password@127.0.0.1:${proxy.address().port}`
  const networkLog = join(cwd, 'network.jsonl')
  const result = await runBench([
    '--baseurl', model.base,
    '--key', 'temporary-test-key',
    'prompt', '截至2026年1月31日累计有多少条记录？',
  ], {
    HTTP_PROXY: proxyURL,
    HTTPS_PROXY: proxyURL,
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
    NODE_EXTRA_CA_CERTS: '',
    SSL_CERT_FILE: certPath,
    ACD_BENCH_RESEARCH_MS: '1500',
    ACD_BENCH_TASK_MS: '6000',
    ACD_BENCH_NETWORK_LOG: networkLog,
  }, cwd, ['--use-env-proxy'])
  assert.equal(result.code, 0, result.stderr)
  const submission = parseSubmission(result.stdout)
  t.after(() => rm(dirname(submission.trace), { recursive: true, force: true }))
  assert.equal(submission.answer, 'proxied')
  const trace = await readTrace(submission.trace)
  const searchEvent = trace.find(row => row.name === 'web_search')
  assert.equal(searchEvent.result, observedSearch)
  const records = countRecords(observedSearch)
  assert.match(observedSearch, /"subject":"Cordis","metric":"article_count".*"values":\[32789\]/)
  assert.match(observedPage, /"subject":"Cordis","metric":"answer_count".*"values":\[37\]/)
  assert.doesNotMatch(observedPage, /"metric":"article_count"/)
  assert.deepEqual(records.map(row => [row.provider, row.dateLabel, row.value]), [
    ['tavily', '2026-01-31', 37], ['tavily', '2026-01-31', 32789], ['serper', 'Feb 2, 2026', 42],
  ])
  for (const record of records) {
    assert.equal(record.source, sharedSource)
    assert.equal(record.sourceType, 'search_snippet')
    assert.equal(record.publishedAt, record.provider === 'tavily' ? '2026-01-31' : 'unknown')
    assert.equal(record.effectiveAt, 'unknown')
    assert.equal(record.match, 'unknown')
    assert.ok(observedSearch.includes(`${record.provider} ${record.fetchedAt}`))
    assert.ok(Date.parse(record.fetchedAt) >= searchEvent.time && Date.parse(record.fetchedAt) <= searchEvent.end_time)
  }
  const fetchEvent = trace.find((row) => row.name === 'web_fetch')
  assert.equal(fetchEvent.result, observedPage)
  const observed = Date.parse(observedPage.match(/^Retrieved \(observation time only\): (.+)$/m)[1])
  assert.ok(observed >= fetchEvent.time && observed <= fetchEvent.end_time)
  assert.deepEqual(countRecords(observedPage), [{
    kind: 'snapshot', fetchedAt: new Date(observed).toISOString(), source: sharedSource, provider: 'firecrawl',
    sourceType: 'page', evidenceRole: 'source', publishedAt: '2026-02-03', dateLabel: 'unknown',
    subject: 'Cordis', metric: 'answer_count', value: 37, effectiveAt: '2026-01-31', match: 'same_day', dateConfidence: 'explicit',
    excerpt: '截至2026年1月31日，Cordis: 回答总数为 37',
  }])
  assert.equal(modelCalls, 4)
  assert.equal(connections.length - tunnelsBeforeTimeout, 1, 'only the final answer needs a new tunnel')
  assert.equal(pageCalls, 1)
  assert.deepEqual(searchCalls.sort(), ['serper', 'tavily'])
  assert.deepEqual([...new Set(connections.map(({ url }) => url))].sort(), expectedHosts)
  const auth = `Basic ${Buffer.from('test-user:test-password').toString('base64')}`
  assert.ok(connections.every((connection) => connection.auth === auth))
  const log = await readFile(networkLog, 'utf8')
  assert.doesNotMatch(log, /test-password|temporary-test-key|test-tavily|test-serper|test-firecrawl|chat\/completions/)
  const events = log.trimEnd().split('\n').map((line) => JSON.parse(line))
  const modelStart = events.find((event) => event.event === 'start' && event.host === '127.0.0.1' && event.method === 'POST')
  assert.ok(modelStart)
  assert.ok(events.some((event) => event.pid === modelStart.pid && event.id === modelStart.id &&
    event.event === 'response' && event.status === 200))
  assert.ok(events.some((event) => event.event === 'sent' && event.method === 'CONNECT' &&
    event.tunnelHost === 'api.firecrawl.dev'))
  assert.ok(events.some((event) => event.event === 'connected' && event.protocol === 'https:' &&
    event.host === 'api.firecrawl.dev'))
})

test('acd-bench fails before making requests when the configured CA bundle contains no certificates', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'acd-bench-invalid-ca-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const networkLog = join(cwd, 'network.jsonl')
  const caPath = join(cwd, 'ca.pem')
  await writeFile(caPath, 'invalid CA bundle\n')
  const result = await runBench([
    '--baseurl', 'https://127.0.0.1', '--key', 'temporary-test-key', 'prompt', 'preflight',
  ], {
    NODE_EXTRA_CA_CERTS: '',
    SSL_CERT_FILE: caPath,
    ACD_BENCH_NETWORK_LOG: networkLog,
  }, cwd)
  assert.equal(result.code, 1)
  assert.match(result.stderr, /CA bundle.*SSL_CERT_FILE/)
  assert.equal(result.stdout, '')
  await assert.rejects(readFile(networkLog), { code: 'ENOENT' })
})

test('acd-bench retries a 503 after writing a task file without replaying the tool', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'acd-bench-output-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const requests = []
  const model = await startServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      requests.push(Buffer.concat(chunks).toString('utf8'))
      if (requests.length === 1) {
        complete(response, {
          content: null,
          tool_calls: [{
            id: 'write-1',
            type: 'function',
            function: {
              name: 'write_file',
              arguments: JSON.stringify({ path: 'reports/answer.txt', text: '42', content: '19 与 23 的求和结果' }),
            },
          }],
        }, 'tool_calls')
      } else if (requests.length === 2) {
        response.writeHead(503)
        response.end('temporarily unavailable')
      } else {
        complete(response, { content: '42' })
      }
    })
  })
  t.after(model.close)
  const result = await runBench([
    '--baseurl', model.base, '--key', 'temporary-test-key', 'prompt', '求和并将结果写入文件。',
  ], {}, cwd)
  assert.equal(result.code, 0, result.stderr)
  const submission = parseSubmission(result.stdout)
  t.after(() => rm(dirname(submission.trace), { recursive: true, force: true }))
  assert.equal(submission.answer, '42')
  assert.equal(requests.length, 3)
  assert.equal(requests[2], requests[1])
  assert.equal(JSON.parse(requests[2]).messages.at(-1).role, 'tool')
  assert.deepEqual(submission.outputs, [{ path: 'reports/answer.txt', content: '19 与 23 的求和结果' }])
  assert.equal(await readFile(join(cwd, submission.outputs[0].path), 'utf8'), '42')
  const trace = await readTrace(submission.trace)
  assert.deepEqual(trace.map(({ seq, turn }) => [seq, turn]), [[0, 1], [1, 1], [2, 1], [3, 1]])
  assert.equal(trace[1].content, '')
  assert.equal(trace[2].name, 'write_file')
})

test('acd-bench downloads attachments, sends images, and prints a valid submission', async () => {
  const modelRequests = []
  const modelHeaders = []
  const model = await startServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      modelRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      modelHeaders.push(request.headers)
      complete(response, { content: '图像和文件已处理。' })
    })
  })
  const assets = await startServer((request, response) => {
    if (request.url.startsWith('/image.png')) {
      response.writeHead(200, { 'content-type': 'image/png' })
      response.end(Buffer.from(PNG_BASE64, 'base64'))
      return
    }
    if (request.url === '/notes.txt') {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('attachment notes: hello')
      return
    }
    response.writeHead(404)
    response.end('missing')
  })

  const prompt = [
    '请查看附件。',
    `![附件 1](${assets.base}/image.png?signature=private-image)`,
    '',
    `[附件 2](${assets.base}/notes.txt)`,
  ].join('\n')

  try {
    const result = await runBench([
      '--baseurl', model.base,
      '--key', 'temporary-test-key',
      'prompt', prompt,
    ])

    assert.equal(result.code, 0)
    assert.equal(result.stderr, '')
    const submission = parseSubmission(result.stdout)
    assert.equal(submission.answer, '图像和文件已处理。')
    assert.deepEqual(submission.outputs, [])
    assert.match(submission.trace, /\.jsonl$/)
    assert.deepEqual(Object.keys(submission).sort(), ['answer', 'outputs', 'trace'])

    const trace = await readTrace(submission.trace)
    assert.ok(Array.isArray(trace))
    assert.deepEqual(trace.map((record) => record.role), ['user', 'assistant'])
    assert.equal(trace[0].seq, 0)
    assert.equal(trace[1].seq, 1)
    assert.equal(trace[0].turn, 1)
    assert.ok(Math.abs(trace[0].time - Date.now()) < 60_000)
    assert.equal(trace[0].content, '请查看附件。\n[附件 1]\n\n[附件 2]')
    // Harness-Bench rejects any field outside the role's exact whitelist.
    assert.deepEqual(Object.keys(trace[0]).sort(), ['content', 'role', 'seq', 'time', 'turn'])
    assert.deepEqual(Object.keys(trace[1]).sort(), ['content', 'role', 'seq', 'time', 'turn'])
    assert.doesNotMatch(result.stdout, /temporary-test-key/)

    assert.equal(modelRequests.length, 1)
    // The platform credential must win over any local DEEPSEEK_API_KEY.
    assert.equal(modelHeaders[0].authorization, 'Bearer temporary-test-key')
    assert.equal(modelRequests[0].model, 'deepseek-flash')
    assert.equal(modelRequests[0].stream, false)
    assert.deepEqual(
      modelRequests[0].tools.map((tool) => tool.function.name).sort(),
      ['build_timeline', 'calculate_changes', 'crawl_topic', 'read', 'web_fetch', 'web_search', 'write_file'],
    )
    const message = modelRequests[0].messages.at(-1)
    assert.deepEqual(message.content.map((part) => part.type), ['text', 'image_url'])
    assert.ok(message.content[0].text.startsWith(prompt))
    assert.match(message.content[0].text, /\[本地附件 2\].*notes\.txt/)
    assert.equal(
      message.content[1].image_url.url,
      `data:image/png;base64,${PNG_BASE64}`,
    )
    await rm(dirname(submission.trace), { recursive: true, force: true })
  } finally {
    await model.close()
    await assets.close()
  }
})

test('acd-bench reports a model failure as an error submission instead of crashing', async () => {
  const model = await startServer((request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end('{"error":{"message":"mock failure"}}')
    })
  })
  try {
    const result = await runBench([
      '--baseurl', model.base,
      '--key', 'temporary-test-key',
      'prompt', '简单任务',
    ])
    assert.equal(result.code, 1)
    const submission = parseSubmission(result.stdout)
    assert.match(submission.answer, /HTTP 500/)
    assert.match(result.stderr, /HTTP 500/)
    assert.deepEqual(submission.outputs, [])
    const trace = await readTrace(submission.trace)
    assert.ok(Array.isArray(trace))
    await rm(dirname(submission.trace), { recursive: true, force: true })
  } finally {
    await model.close()
  }
})

test('acd-bench records a redacted user trace when attachment preparation fails', async (t) => {
  const key = 'temporary-test-key'
  const result = await runBench([
    '--baseurl', 'http://127.0.0.1:1', '--key', key, 'prompt',
    `请查看附件。[附件 1](data:${key})`,
  ])
  const submission = parseSubmission(result.stdout)
  t.after(() => rm(dirname(submission.trace), { recursive: true, force: true }))
  assert.equal(result.code, 1)
  assert.match(submission.answer, /Malformed data URL: \[附件 1\]/)
  const trace = await readTrace(submission.trace)
  assert.equal(trace.length, 1)
  assert.deepEqual(trace[0], {
    seq: 0,
    turn: 1,
    time: trace[0].time,
    role: 'user',
    content: '请查看附件。[附件 1]',
  })
  assert.ok(Number.isInteger(trace[0].time) && trace[0].time > 0)
})

test('acd-bench fails when the final response is empty after a tool step', async (t) => {
  let requests = 0
  const model = await startServer((request, response) => {
    request.resume()
    request.on('end', () => {
      if (++requests === 1) {
        complete(response, {
          content: '正在读取。',
          tool_calls: [{
            id: 'call-1',
            type: 'function',
            function: { name: 'read', arguments: '{"path":"README.md"}' },
          }],
        }, 'tool_calls')
      } else {
        complete(response, { content: ' ' })
      }
    })
  })
  t.after(model.close)
  const result = await runBench([
    '--baseurl', model.base, '--key', 'temporary-test-key', 'prompt', '请读取 README。',
  ])
  const submission = parseSubmission(result.stdout)
  t.after(() => rm(dirname(submission.trace), { recursive: true, force: true }))
  assert.equal(result.code, 1)
  assert.match(submission.answer, /did not return a textual final answer/)
  assert.equal(requests, 2)
  const trace = await readTrace(submission.trace)
  assert.deepEqual(trace.map((record) => record.role), ['user', 'assistant', 'tool'])
  assert.equal(trace[1].content, '正在读取。')
})

test('acd-bench rejects a truncated or incomplete JSON completion', async (t) => {
  for (const [body, error] of [
    ['{"choices":', /malformed completion JSON/],
    ['{"choices":[{"message":{"content":"unfinished"}}]}', /needs a message and finish_reason/],
  ]) {
    const model = await startServer((request, response) => {
      request.resume()
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(body)
    })
    try {
      const result = await runBench([
        '--baseurl', model.base, '--key', 'temporary-test-key', 'prompt', '简单任务',
      ])
      const submission = parseSubmission(result.stdout)
      t.after(() => rm(dirname(submission.trace), { recursive: true, force: true }))
      assert.equal(result.code, 1)
      assert.match(submission.answer, error)
    } finally {
      await model.close()
    }
  }
})

test('acd-bench exposes text attachments to tools and records tool traces', async () => {
  const bodies = []
  const model = await startServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      bodies.push(body)
      if (bodies.length === 1) {
        const content = body.messages.at(-1).content
        const text = Array.isArray(content)
          ? content.find((part) => part.type === 'text')?.text ?? ''
          : content
        const path = String(text).match(/\[本地附件 2\]\s+(\S+)/)?.[1]
        assert.ok(path, 'the local notes path must be in the model prompt')
        complete(response, {
          content: null,
          tool_calls: [{
            id: 'call-1',
            type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ path }) },
          }],
        }, 'tool_calls')
      } else {
        complete(response, { content: '文件内容已读取。' })
      }
    })
  })
  const assets = await startServer((request, response) => {
    if (request.url.startsWith('/image.png')) {
      response.writeHead(200, { 'content-type': 'image/png' })
      response.end(Buffer.from(PNG_BASE64, 'base64'))
      return
    }
    if (request.url === '/notes.txt') {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('attachment notes: hello')
      return
    }
    response.writeHead(404)
    response.end('missing')
  })

  const prompt = [
    '请读取附件。',
    `![附件 1](${assets.base}/image.png?signature=private-image)`,
    '',
    `[附件 2](${assets.base}/notes.txt)`,
  ].join('\n')

  try {
    const result = await runBench([
      '--baseurl', model.base,
      '--key', 'temporary-test-key',
      'prompt', prompt,
    ])
    assert.equal(result.code, 0)
    const submission = parseSubmission(result.stdout)
    assert.equal(submission.answer, '文件内容已读取。')
    const trace = await readTrace(submission.trace)
    assert.deepEqual(trace.map((record) => record.role), ['user', 'assistant', 'tool', 'assistant'])
    const tool = trace[2]
    assert.equal(tool.name, 'read')
    assert.equal(typeof tool.arguments, 'object')
    assert.match(String(tool.result), /attachment notes: hello/)
    assert.deepEqual(
      Object.keys(tool).sort(),
      ['arguments', 'end_time', 'name', 'result', 'role', 'seq', 'time', 'turn'],
    )
    assert.ok(tool.end_time >= tool.time)
    assert.equal('content' in tool, false)
    assert.ok(bodies[1].messages.some((message) =>
      message.role === 'tool' && String(message.content).includes('attachment notes: hello')))
    await rm(dirname(submission.trace), { recursive: true, force: true })
  } finally {
    await model.close()
    await assets.close()
  }
})
