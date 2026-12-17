/**
 * Minimal feasibility smoke test: the built public entry loads, the CLI answers
 * `--help`, and a standalone plugin can register, execute, and dispose a tool
 * on the DSH Cordis runtime. This is intentionally smaller than the full-tree
 * suites; it answers "does the project run at all?" in one pass.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'

import { DEFAULT_CONFIG_PATH, main, parseArgs } from '../lib/main.js'
import ToolsService, { defineTool } from '../lib/core/tools/index.js'

const fakeAgent = { id: 'agent-1', sessionId: 'session-1' }

test('the built entry point exposes a working CLI surface', async () => {
  assert.equal(DEFAULT_CONFIG_PATH, 'profiles/cordis.yml')
  assert.deepEqual(parseArgs(['--prompt', 'hello']), {
    configPath: DEFAULT_CONFIG_PATH,
    prompt: 'hello',
  })
  assert.equal(await main(['--help']), 0)
})

test('a minimal plugin tree registers, executes, and disposes a tool', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(ToolsService)
    await ctx.plugin({
      name: 'minimal-echo',
      inject: ['tools'],
      apply(pluginCtx) {
        pluginCtx.effect(() => pluginCtx.tools.register(defineTool({
          name: 'echo',
          description: 'Echo text back.',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false,
          },
          async execute(args) {
            return `echo: ${args.text}`
          },
        })))
      },
    })

    assert.deepEqual(ctx.tools.schemas().map((schema) => schema.name), ['echo'])
    const results = await ctx.tools.execute(
      [{ id: 'smoke-1', name: 'echo', args: { text: 'ok' } }],
      { agent: fakeAgent },
    )
    assert.deepEqual(results, [
      { content: [{ type: 'text', text: 'echo: ok' }], isError: false },
    ])
  } finally {
    await ctx.fiber.dispose()
  }
  assert.equal(ctx.tools, undefined)
})
