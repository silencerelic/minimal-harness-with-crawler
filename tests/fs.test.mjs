/**
 * Behavior tests for the local filesystem provider and the model-facing
 * `read` tool built on the `ctx.fs` seam.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

import FileSystem from '../lib/core/fs/index.js'
import { LocalFsProvider } from '../lib/plugins/providers/fs-local/index.js'
import SystemPrompt from '../lib/core/system-prompt/index.js'
import ToolsService from '../lib/core/tools/index.js'
import { applyReadTool } from '../lib/plugins/tools/fs/index.js'

const fakeAgent = { id: 'agent-1', sessionId: 'session-1' }

async function makeWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), 'acd-fs-'))
  await writeFile(join(dir, 'note.txt'), 'alpha\nbeta\ngamma\ndelta\n', 'utf8')
  return dir
}

async function withReadStack(cwd, run) {
  const ctx = new Context()
  await ctx.plugin(ToolsService)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(FileSystem, { provider: 'local' })
  ctx.fs.registerProvider(new LocalFsProvider({ cwd, maxReadBytes: 1_000_000 }))
  applyReadTool(ctx, { limit: 10, maxBytes: 1000 })
  try {
    return await run(ctx)
  } finally {
    await ctx.fiber.dispose()
  }
}

test('local provider stats and reads within its byte window', async () => {
  const dir = await makeWorkspace()
  try {
    const provider = new LocalFsProvider({ cwd: dir, maxReadBytes: 1_000_000 })
    const stat = await provider.stat('note.txt')
    assert.equal(stat.kind, 'file')
    assert.ok(stat.size > 0)

    const read = await provider.readFile('note.txt')
    assert.equal(read.content, 'alpha\nbeta\ngamma\ndelta\n')
    assert.equal(read.totalLines, 5)
    assert.equal(read.truncated, false)

    const capped = await new LocalFsProvider({ cwd: dir, maxReadBytes: 5 }).readFile('note.txt')
    assert.equal(capped.content, 'alpha')
    assert.equal(capped.truncated, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('local provider reports missing paths and directories with stable codes', async () => {
  const dir = await makeWorkspace()
  try {
    const provider = new LocalFsProvider({ cwd: dir, maxReadBytes: 1_000 })

    await assert.rejects(provider.readFile('missing.txt'), (error) => error.code === 'FS_NOT_FOUND')
    await assert.rejects(provider.readFile('.'), (error) => error.code === 'FS_NOT_A_FILE')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('read renders line-numbered windows', async () => {
  const dir = await makeWorkspace()
  try {
    await withReadStack(dir, async (ctx) => {
      const [result] = await ctx.tools.execute(
        [{ id: 'r1', name: 'read', args: { path: 'note.txt', offset: 2, limit: 2 } }],
        { agent: fakeAgent },
      )

      assert.equal(result.isError, false)
      const text = result.content[0].text
      assert.match(text, /note\.txt \(5 lines\)/)
      assert.match(text, /^ {5}2\tbeta$/m)
      assert.match(text, /^ {5}3\tgamma$/m)
      assert.doesNotMatch(text, /alpha/)
      assert.doesNotMatch(text, /delta/)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('read failures surface as tool error results', async () => {
  const dir = await makeWorkspace()
  try {
    await withReadStack(dir, async (ctx) => {
      const [result] = await ctx.tools.execute(
        [{ id: 'r1', name: 'read', args: { path: 'missing.txt' } }],
        { agent: fakeAgent },
      )

      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /No such file/)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('read registers its prompt section alongside the tool', async () => {
  const dir = await makeWorkspace()
  try {
    await withReadStack(dir, async (ctx) => {
      assert.equal(ctx.tools.get('read')?.name, 'read')
      assert.match(ctx.systemPrompt.assemble(), /Use read to inspect a file/)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
