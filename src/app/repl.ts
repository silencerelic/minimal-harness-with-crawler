/**
 * Line-oriented interactive conversation (`acd --plain` or a non-TTY input).
 * It shares session, turn, cancellation, and reset behavior with the full-screen
 * TUI through `ConversationController`.
 * @module @agent-crawler/app/repl
 */

import { createInterface } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '../core/error/index.ts'
import { ConversationController } from './conversation.ts'
import { HistoryStore, type HistorySummary } from './history.ts'
import { handleProviderCommand } from './providers.ts'
import { renderSessionEvent } from './transcript.ts'

/** Terminal streams and presentation switches for one REPL run. */
export interface ReplOptions {
  /** Input stream; defaults to `process.stdin`. */
  readonly input?: NodeJS.ReadableStream
  /** Output stream; defaults to `process.stdout`. */
  readonly output?: NodeJS.WritableStream
  /** Enables the prompt and ANSI colors; main sets this when both ends are TTYs. */
  readonly interactive?: boolean
  /** History directory override, mainly for tests. */
  readonly historyDir?: string
}

const BANNER = [
  '    █████╗  ██████╗ ██████╗ ',
  '   ██╔══██╗██╔════╝ ██╔══██╗',
  '   ███████║██║      ██║  ██║',
  '   ██╔══██║██║      ██║  ██║',
  '   ██║  ██║╚██████╗ ██████╔╝',
  '   ╚═╝  ╚═╝ ╚═════╝ ╚═════╝ ',
]

const HELP = [
  '/help           显示帮助',
  '/history        列出已保存的对话',
  '/history <编号>  打开一条历史对话',
  '/clear          清空当前会话，开始新会话',
  '/provider       查看搜索/抓取 provider 及可用项',
  '/provider search <id>[,<id>...]  切换搜索 provider（逗号分隔为融合）',
  '/provider fetch <id>[,<id>...]   切换抓取 provider（逗号分隔为顺序降级）',
  '/exit           退出（空闲时也可使用 Ctrl+C 或 Ctrl+D）',
  '执行中按 Ctrl+C 取消当前轮，不退出。',
]

/**
 * Run the line REPL until the input closes or `/exit` is typed.
 * @param ctx - mounted context providing the agent services.
 * @param options - streams and presentation switches.
 * @returns the process exit code.
 */
export async function runRepl(ctx: Context, options: ReplOptions = {}): Promise<number> {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const interactive = options.interactive ?? false
  const conversation = await ConversationController.create(ctx)
  const history = new HistoryStore(options.historyDir)
  history.useSession(conversation.snapshot.sessionId)
  let lastHistory: HistorySummary[] = []
  const route = conversation.snapshot.route
  const write = (line?: string): void => {
    output.write(`${line ?? ''}\n`)
  }
  const cyan = (text: string): string => interactive ? `\u001b[36m${text}\u001b[0m` : text
  const dim = (text: string): string => interactive ? `\u001b[2m${text}\u001b[0m` : text
  const status = (): string => dim(`${route.provider}/${route.model} · 就绪 · 待处理 0`)

  const rl = createInterface({ input, output, terminal: interactive })
  const prompt = (): void => {
    if (interactive) rl.prompt()
  }
  rl.on('SIGINT', () => {
    if (conversation.snapshot.status !== 'idle') {
      if (conversation.snapshot.status !== 'cancelling') {
        write('')
        write(dim('正在取消本轮…'))
        conversation.cancel()
      }
      return
    }
    if (rl.line.length > 0) {
      rl.write(null, { ctrl: true, name: 'u' })
      prompt()
      return
    }
    write('')
    rl.close()
  })

  history.onError = (error) => {
    write(`[历史保存失败] ${formatError(error)}`)
  }

  const offConversation = conversation.subscribe({
    event: (event) => {
      history.append(event)
      for (const line of renderSessionEvent(event)) write(line)
    },
  })

  if (interactive) {
    for (const line of BANNER) write(cyan(line))
    write()
    write('agent-crawler-demo')
    write(dim('/help 帮助 · /provider 切换 provider · /clear 清空 · /exit 退出 · Ctrl+C 取消/退出'))
    write()
  }
  const printHistory = async (): Promise<void> => {
    try {
      await history.flush()
      lastHistory = await history.list()
      if (lastHistory.length === 0) {
        write('暂无历史对话。')
        return
      }
      write('历史对话：')
      lastHistory.forEach((item, index) => {
        write(`${index + 1}. ${formatHistoryTime(item.updatedAt)}  ${item.title}  (${item.messages} 条)`)
      })
      write('输入 /history <编号> 打开。')
    } catch (error) {
      write(`[历史读取失败] ${formatError(error)}`)
    }
  }

  const openHistory = async (raw: string): Promise<void> => {
    if (!/^[1-9]\d*$/.test(raw)) {
      write('用法：/history <编号>，先输入 /history 查看列表。')
      return
    }
    const item = lastHistory[Number(raw) - 1]
    if (item === undefined) {
      write('编号超出范围，请先输入 /history 刷新列表。')
      return
    }
    try {
      const record = await history.read(item.path)
      await history.flush()
      history.suspend()
      const sessionId = await conversation.restore(record.events)
      history.useSession(sessionId, record.path)
      history.resume()
      write(`已打开历史对话：${record.title}`)
      write(status())
    } catch (error) {
      history.resume()
      write(`[错误] ${formatError(error)}`)
    }
  }

  write(status())
  write(dim(`Session: ${conversation.snapshot.sessionId}`))
  prompt()

  try {
    for await (const raw of rl) {
      const text = raw.trim()
      if (text.length === 0) {
        prompt()
        continue
      }
      if (text === '/exit' || text === '/quit') break
      if (text === '/help') {
        for (const line of HELP) write(line)
        prompt()
        continue
      }
      if (text === '/history') {
        await printHistory()
        prompt()
        continue
      }
      if (text.startsWith('/history ')) {
        await openHistory(text.slice('/history '.length).trim())
        prompt()
        continue
      }
      if (text === '/clear') {
        await history.flush()
        await conversation.clear()
        history.useSession(conversation.snapshot.sessionId)
        write('已清空会话。')
        write(dim(`Session: ${conversation.snapshot.sessionId}`))
        prompt()
        continue
      }
      if (text === '/provider' || text.startsWith('/provider ')) {
        try {
          write(handleProviderCommand(ctx, text.slice('/provider'.length)))
        } catch (error) {
          write(`[错误] ${formatError(error)}`)
        }
        prompt()
        continue
      }
      if (text.startsWith('/')) {
        write(`未知命令：${text}。输入 /help 查看可用命令。`)
        prompt()
        continue
      }

      const outcome = await conversation.send(text)
      if (outcome.status === 'completed') write('\n本轮完成')
      if (outcome.status === 'cancelled') write('\n本轮已取消')
      if (outcome.status === 'failed') write(`\n[错误] ${formatError(outcome.error)}`)
      write(status())
      prompt()
    }
  } finally {
    offConversation()
    conversation.dispose()
    rl.close()
    await history.flush()
  }

  if (interactive) write(dim('再见。'))
  return 0
}

/** Format a failure without leaking a stack trace into the conversation. */
function formatError(error: unknown): string {
  if (error instanceof HarnessError) return `[${error.code}] ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/** Compact local timestamp for the history list. */
function formatHistoryTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '--'
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
