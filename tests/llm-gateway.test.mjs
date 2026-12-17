import test from 'node:test'
import assert from 'node:assert/strict'
import { DeepseekAdapter } from '#plugin/llm-deepseek'

const options = { apiKey: 'test', baseURL: 'https://model.example', model: 'test', stream: false }
const run = (adapter, signal) => Array.fromAsync(adapter.stream({ messages: [] }, signal))

test('gateway retries stop at the configured limit and report the final status', async (t) => {
  const statuses = [502, 503, 504]
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('unavailable', { status: statuses.shift() }))
  await assert.rejects(run(new DeepseekAdapter({ ...options, gatewayRetryDelaysMs: [1, 1] })), /HTTP 504/)
  assert.equal(fetch.mock.callCount(), 3)
})

test('gateway retries are opt-in and exclude client errors and bad credentials', async (t) => {
  const statuses = [503, 401, 403, 429, 500]
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('error', { status: statuses.shift() }))
  for (const status of [...statuses]) {
    const adapter = new DeepseekAdapter({ ...options, gatewayRetryDelaysMs: status === 503 ? [] : [1, 1] })
    await assert.rejects(run(adapter), new RegExp('HTTP ' + status))
  }
  assert.equal(fetch.mock.callCount(), 5)
  assert.throws(() => new DeepseekAdapter({ ...options, gatewayRetryDelaysMs: [-1] }), /gatewayRetryDelaysMs/)
})

test('deadline interrupts gateway backoff before a second request', async (t) => {
  const controller = new AbortController()
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    setImmediate(() => controller.abort())
    return new Response('unavailable', { status: 503 })
  })
  await assert.rejects(run(new DeepseekAdapter({ ...options, gatewayRetryDelaysMs: [2000] }), controller.signal))
  assert.equal(fetch.mock.callCount(), 1)
})

test('invalid generation settings fail while resolving the adapter', () => {
  for (const [config, field] of [
    [{ temperature: 2.1 }, /model\.temperature/],
    [{ research: { maxTokens: 0 } }, /research\.maxTokens/],
    [{ final: { reasoningEffort: ' ' } }, /final\.reasoningEffort/],
    [{ final: { maxToken: 500 } }, /Unknown generation option final\.maxToken/],
  ]) assert.throws(() => new DeepseekAdapter({ ...options, ...config }), field)
})
