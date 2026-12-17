/**
 * `acd` launcher: parse the command line, mount the plugin tree from the
 * resolved Cordis config, then start an interactive conversation, drive one
 * agent turn, or run the model-free crawl command.
 * @module @agent-crawler/app
 */

import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { CrawlService } from '../core/crawl/index.ts'
import { HarnessError } from '../core/error/index.ts'
import { createUserMessage } from '../core/llm/index.ts'
import { CRAWL_COMMAND, parseArgs, printUsage } from './args.ts'
import { readImage } from './image.ts'
import { mountTree } from './mount.ts'
import { formatPresetList, resolvePreset } from './presets.ts'
import { runRepl } from './repl.ts'
import { printCrawlResult, printTranscript } from './transcript.ts'
import { runTui } from './tui/index.ts'

export type { CliOptions } from './args.ts'
export type { ReplOptions } from './repl.ts'
export type { TuiOptions } from './tui/index.ts'
export { DEFAULT_CONFIG_PATH, DEFAULT_CRAWL_CONFIG_PATH, parseArgs } from './args.ts'
export { runRepl } from './repl.ts'
export { runTui } from './tui/index.ts'

/**
 * Run the launcher once.
 * @param argv - arguments after the executable name.
 * @returns the process exit code.
 */
export async function main(argv: readonly string[]): Promise<number> {
  const options = parseArgs(argv)
  if (options.help === true) {
    printUsage()
    return 0
  }
  if (options.listPresets === true) {
    console.log(await formatPresetList())
    return 0
  }
  const crawlCommand = argv[0] === CRAWL_COMMAND
  if (crawlCommand && options.crawl === undefined) {
    printUsage()
    return 2
  }

  const configPath = options.preset === undefined
    ? resolve(options.configPath)
    : await resolvePreset(options.preset)
  const ctx = new Context()
  try {
    await mountTree(ctx, configPath)

    if (options.crawl !== undefined) {
      const crawl: CrawlService | undefined = ctx.crawl
      if (crawl === undefined) {
        throw new HarnessError(
          `Config ${configPath} does not provide ctx.crawl; add the crawl plugin or pass a crawl profile`,
          'CLI_MISSING_SERVICE',
        )
      }
      printCrawlResult(await crawl.run({
        topic: options.crawl,
        ...(options.site === undefined ? {} : { site: options.site }),
        ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
      }))
      return 0
    }

    if (ctx.sessions === undefined || ctx.agents === undefined || ctx.agentLoop === undefined) {
      throw new HarnessError(
        `Config ${configPath} does not provide the agent services (ctx.sessions, ctx.agents, ctx.agentLoop); use an agent profile or run \`acd crawl\` for model-free crawling`,
        'CLI_MISSING_SERVICE',
      )
    }

    if (options.prompt === undefined) {
      const tty = process.stdin.isTTY === true && process.stdout.isTTY === true
      const plain = options.plain === true || process.env.ACD_PLAIN === '1'
      if (tty && !plain) return await runTui(ctx, { interactive: true })
      return await runRepl(ctx, {
        input: process.stdin,
        output: process.stdout,
        interactive: tty,
      })
    }

    const prompt = options.prompt
    const image = options.image === undefined ? undefined : await readImage(options.image)
    const cwd = process.cwd()
    const sessionId = ctx.sessions.create({ cwd })
    ctx.sessions.append(sessionId, {
      type: 'user/message',
      message: createUserMessage({
        content: [
          { type: 'text', text: prompt },
          ...(image === undefined ? [] : [image]),
        ],
      }),
    })
    const agent = await ctx.agents.create({ sessionId })
    await ctx.agentLoop.runTurn(agent)

    printTranscript(ctx.sessions.events(sessionId))
    return 0
  } finally {
    await ctx.fiber.dispose()
  }
}
