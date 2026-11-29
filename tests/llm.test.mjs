/**
 * Behavior tests for the model-stream vocabulary adopted from the upstream
 * `dsh-llm` block/delta protocol. The assembler is the single place that turns
 * indexed deltas into complete assistant blocks; the loop consumes only that.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { BlockAssembler } from '../lib/core/llm/index.js'

test('assembles streamed text and reports usage and finish', () => {
  const assembler = new BlockAssembler()
  assembler.push({ type: 'block-start', index: 0, blockType: 'text' })
  assembler.push({ type: 'text-delta', index: 0, text: 'hel' })
  assembler.push({ type: 'text-delta', index: 0, text: 'lo' })
  assembler.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } })
  assembler.push({ type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } })
  assembler.push({ type: 'finish', reason: { kind: 'stop' } })

  assert.deepEqual(assembler.blocks(), [{ type: 'text', text: 'hello' }])
  assert.deepEqual(assembler.usage, { inputTokens: 3, outputTokens: 2 })
  assert.deepEqual(assembler.finish, { kind: 'stop' })
})

test('assembles a tool call from partial deltas', () => {
  const assembler = new BlockAssembler()
  assembler.push({ type: 'block-start', index: 0, blockType: 'tool-call' })
  assembler.push({ type: 'tool-call-delta', index: 0, id: 'call-1', name: 'read', argumentsDelta: '{"path":' })
  assembler.push({ type: 'tool-call-delta', index: 0, id: 'call-1', argumentsDelta: '"note.txt"}' })
  assembler.push({
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"note.txt"}' },
  })
  assembler.push({ type: 'finish', reason: { kind: 'tool-calls' } })

  assert.deepEqual(assembler.blocks(), [{
    type: 'tool-call',
    id: 'call-1',
    name: 'read',
    arguments: '{"path":"note.txt"}',
  }])
  assert.deepEqual(assembler.finish, { kind: 'tool-calls' })
})

test('max-token truncation drops tool calls that cannot be executed', () => {
  const assembler = new BlockAssembler()
  assembler.push({ type: 'text-delta', index: 0, text: 'partial answer' })
  assembler.push({ type: 'tool-call-delta', index: 1, id: 'call-1', name: 'read', argumentsDelta: '{"path":"x"}' })
  assembler.push({ type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"x"}' } })
  assembler.push({ type: 'finish', reason: { kind: 'max-tokens' } })

  assert.deepEqual(assembler.blocks(), [{ type: 'text', text: 'partial answer' }])
})

test('delta-only adapters still assemble and default to a stop finish', () => {
  const assembler = new BlockAssembler()
  assembler.push({ type: 'reasoning-delta', index: 0, text: 'thinking' })
  assembler.push({ type: 'text-delta', index: 1, text: 'answer' })

  assert.deepEqual(assembler.blocks(), [
    { type: 'reasoning', text: 'thinking' },
    { type: 'text', text: 'answer' },
  ])
  assert.deepEqual(assembler.finish, { kind: 'stop' })
})

test('a block-end value is authoritative over previously streamed deltas', () => {
  const assembler = new BlockAssembler()
  assembler.push({ type: 'text-delta', index: 0, text: 'draft' })
  assembler.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'final' } })

  assert.deepEqual(assembler.blocks(), [{ type: 'text', text: 'final' }])
})

test('an unknown chunk fails loud instead of being silently skipped', () => {
  const assembler = new BlockAssembler()
  assert.throws(() => assembler.push({ type: 'unknown' }), /Unknown stream chunk/)
})
