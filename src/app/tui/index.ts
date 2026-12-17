/**
 * Full-screen terminal UI. It owns raw-mode input, alternate-screen lifecycle,
 * resize handling, and the short Q-bounce animation; conversation and turn
 * behavior stay in `ConversationController`.
 * @module @agent-crawler/app/tui
 */

import { emitKeypressEvents } from 'node:readline'
import type { Key } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import { isRecord } from '../../core/util/guards.ts'
import { ConversationController } from '../conversation.ts'
import { HistoryStore } from '../history.ts'
import { extractImagePaths } from '../image.ts'
import { handleProviderCommand } from '../providers.ts'
import { inputCursorPosition, renderFrame } from './render.ts'
import {
  appendNotice,
  applyConversationState,
  applySessionEvent,
  applyTurnOutcome,
  attachImage,
  backspaceInput,
  clearInput,
  clearText,
  closeHistory,
  createTuiState,
  deleteInput,
  historyNext,
  historyPrev,
  moveHistory,
  insertInput,
  moveCursor,
  openHistory,
  rememberInput,
  removeLastAttachment,
  scrollBy,
  setBounce,
  setCursor,
  type TuiState,
} from './state.ts'

/** Streams and terminal overrides for one TUI run. */
export interface TuiOptions {
  /** Input stream; defaults to `process.stdin`. */
  readonly input?: NodeJS.ReadableStream
  /** Output stream; defaults to `process.stdout`. */
  readonly output?: NodeJS.WritableStream
  /** Enables raw mode, alternate-screen output, and ANSI color. */
  readonly interactive?: boolean
  /** Fixed frame width, mainly for tests. */
  readonly width?: number
  /** Fixed frame height, mainly for tests. */
  readonly height?: number
  /** History directory override, mainly for tests. */
  readonly historyDir?: string
}

const ALT_ON = '\u001b[?1049h'
const ALT_OFF = '\u001b[?1049l'
const HIDE_CURSOR = '\u001b[?25l'
const SHOW_CURSOR = '\u001b[?25h'
const HOME = '\u001b[H'
const CLEAR_BELOW = '\u001b[0J'
const RESET = '\u001b[0m'

const BOUNCE = [0, 0.95, 0.6, 0.28, 0.1, 0] as const
const BOUNCE_INTERVAL_MS = 28
const SCROLL_STEP = 3

const HELP_TEXT = [
  '/help    显示帮助',
  '/history 选择并打开已保存的对话',
  '/clear   清空当前会话，开始新会话',
  '/provider 查看或切换搜索/抓取 provider',
  '/provider search <id>[,<id>...]  切换搜索 provider（逗号分隔为融合）',
  '/provider fetch <id>[,<id>...]   切换抓取 provider（逗号分隔为顺序降级）',
  '/image <path>  附加一张本地图片（也可直接拖入图片路径）',
  '/exit   退出（空闲时也可使用 Ctrl+C 或 Ctrl+D）',
  '↑/↓ 滚动聊天记录，PgUp/PgDn 翻页，Ctrl+↑/↓ 浏览输入历史。',
  '附件会显示在输入框上方；Backspace 在空输入时移除最后一张。',
  '执行中按 Ctrl+C 或 Esc 取消当前轮，不退出。',
].join('\n')

interface TtyCapable {
  readonly isTTY?: boolean
  setRawMode?(mode: boolean): void
}

/** Run the full-screen TUI until the user exits. */
export async function runTui(ctx: Context, options: TuiOptions = {}): Promise<number> {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const interactive = options.interactive ?? false
  const conversation = await ConversationController.create(ctx)
  const history = new HistoryStore(options.historyDir)
  history.useSession(conversation.snapshot.sessionId)
  let state: TuiState = createTuiState(conversation.snapshot)
  let closed = false
  let bounceTimer: NodeJS.Timeout | undefined
  let attachTimer: NodeJS.Timeout | undefined
  let scheduled = false
  let resolveDone: (code: number) => void = () => {}
  const done = new Promise<number>((resolve) => { resolveDone = resolve })
  const tty = isTtyCapable(input) ? input : undefined
  const color = interactive && colorsEnabled()

  const size = (): { width: number; height: number } => {
    const columns = isRecord(output) ? positive(output.columns) : undefined
    const rows = isRecord(output) ? positive(output.rows) : undefined
    return {
      width: options.width ?? columns ?? 100,
      height: options.height ?? rows ?? 30,
    }
  }

  const draw = (): void => {
    if (closed) return
    const { width, height } = size()
    const hardwareCursor = interactive && state.status === 'idle' && state.mode === 'chat'
    // Raw mode can disable output post-processing, so write CRLF explicitly.
    // Clear each line's tail as well: a shorter frame must not leave remnants
    // from the previous frame to the right of the cursor.
    const frame = renderFrame(state, { width, height, color, hardwareCursor })
      .split('\n')
      .map((line) => `${line}\u001b[K`)
      .join('\r\n')
    output.write(`${HOME}${frame}${CLEAR_BELOW}`)
    if (interactive) {
      const cursor = hardwareCursor ? inputCursorPosition(state, { width, height }) : undefined
      output.write(cursor === undefined
        ? '\u001b[?25l'
        : `\u001b[${cursor.row};${cursor.col}H\u001b[?25h`)
    }
  }

  const scheduleDraw = (): void => {
    if (scheduled || closed) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      draw()
    })
  }

  const update = (change: (current: TuiState) => TuiState): void => {
    state = change(state)
    scheduleDraw()
    scheduleAttachProbe()
  }

  function scheduleAttachProbe(): void {
    if (attachTimer !== undefined) {
      clearTimeout(attachTimer)
      attachTimer = undefined
    }
    if (state.mode !== 'chat' || state.status !== 'idle') return
    const candidate = state.input
    const trimmed = candidate.trim()
    if (/^\/image\b/i.test(trimmed)) return
    const quoted = trimmed.length >= 2
      && (trimmed[0] === "'" || trimmed[0] === '"')
      && trimmed.at(-1) === trimmed[0]
    const path = quoted ? trimmed.slice(1, -1) : trimmed
    if (!/\.(?:png|jpe?g|webp|gif)$/i.test(path)) return
    if (!quoted && /\s/.test(path)) return
    attachTimer = setTimeout(() => {
      attachTimer = undefined
      if (state.mode !== 'chat' || state.status !== 'idle' || state.input !== candidate) return
      void probeAttachments(candidate)
    }, 120)
  }

  async function probeAttachments(raw: string): Promise<void> {
    const extracted = await extractImagePaths(raw)
    if (extracted.images.length === 0) return
    if (state.mode !== 'chat' || state.status !== 'idle' || state.input !== raw) return
    const remaining = extracted.text
    update((current) => appendNotice({
      ...current,
      input: remaining,
      cursor: Array.from(remaining).length,
      attachments: [...current.attachments, ...extracted.images],
    }, attachmentNotice(extracted.images.length, remaining.trim().length > 0), 'ok'))
  }

  function attachmentNotice(count: number, hasText: boolean): string {
    return hasText
      ? `已附加 ${count} 张图片；按 Enter 发送。Backspace 移除最后一张。`
      : `已附加 ${count} 张图片；输入提示词后按 Enter 发送。Backspace 移除最后一张。`
  }

  history.onError = (error: unknown) => {
    update((current) => appendNotice(current, `[历史保存失败] ${errorText(error)}`, 'error'))
  }

  const stopBounce = (): void => {
    if (bounceTimer !== undefined) {
      clearInterval(bounceTimer)
      bounceTimer = undefined
    }
  }

  const pageStep = (): number => Math.max(1, size().height - 8)

  const startBounce = (): void => {
    stopBounce()
    let index = 0
    bounceTimer = setInterval(() => {
      update((current) => setBounce(current, BOUNCE[index] ?? 0))
      index++
      if (index >= BOUNCE.length) stopBounce()
    }, BOUNCE_INTERVAL_MS)
  }

  const cleanup = (): void => {
    stopBounce()
    if (attachTimer !== undefined) {
      clearTimeout(attachTimer)
      attachTimer = undefined
    }
    input.removeListener('keypress', onKey)
    input.removeListener('end', onEnd)
    process.stdout.removeListener('resize', onResize)
    process.removeListener('SIGTERM', onSignal)
    process.removeListener('SIGINT', onSignal)
    try {
      if (interactive && tty?.setRawMode !== undefined) tty.setRawMode(false)
    } catch {
      // The stream may already be closed; terminal restoration continues below.
    }
    try {
      input.pause()
    } catch {
      // A closing stream may reject pause; process exit does not depend on it.
    }
    if (input === process.stdin) {
      try {
        process.stdin.unref()
      } catch {
        // Not every stdin implementation is unref-able.
      }
    }
    if (interactive) output.write(`${RESET}${SHOW_CURSOR}${ALT_OFF}`)
    conversation.dispose()
  }

  const exit = (code = 0): void => {
    if (closed) return
    closed = true
    cleanup()
    resolveDone(code)
  }

  const showHistory = async (): Promise<void> => {
    try {
      await history.flush()
      const items = await history.list()
      if (conversation.snapshot.status !== 'idle') return
      update((current) => openHistory(clearInput(current), items))
    } catch (error) {
      update((current) => appendNotice(clearInput(current), `[历史读取失败] ${errorText(error)}`, 'error'))
    }
  }

  const openSelectedHistory = async (): Promise<void> => {
    const item = state.historyItems[state.historySelection]
    if (item === undefined) return
    try {
      const record = await history.read(item.path)
      await history.flush()
      history.suspend()
      const sessionId = await conversation.restore(record.events)
      history.useSession(sessionId, record.path)
      history.resume()
      update((current) => appendNotice(closeHistory(current), `已打开历史对话：${record.title}`, 'ok'))
    } catch (error) {
      history.resume()
      update((current) => appendNotice(closeHistory(current), `[错误] ${errorText(error)}`, 'error'))
    }
  }

  const submit = (raw: string): void => {
    void submitAsync(raw)
  }

  async function submitAsync(raw: string): Promise<void> {
    if (state.status !== 'idle') return
    const text = raw.trim()
    if (text.length === 0 && state.attachments.length === 0) return

    if (text === '/image' || text.startsWith('/image ')) {
      const path = text.slice('/image'.length).trim()
      if (path.length === 0) {
        update((current) => appendNotice(clearText(current), '用法：/image <path>', 'warn'))
        return
      }
      const extracted = await extractImagePaths(path)
      if (extracted.images.length === 0) {
        update((current) => appendNotice(clearText(current), `无法读取图片：${path}`, 'error'))
        return
      }
      update((current) => {
        let next = clearText(current)
        for (const image of extracted.images) next = attachImage(next, image)
        return appendNotice(next, attachmentNotice(extracted.images.length, false), 'ok')
      })
      return
    }

    if (text.length > 0) {
      const extracted = await extractImagePaths(text)
      if (extracted.images.length > 0) {
        if (state.status !== 'idle') return
        const remaining = extracted.text
        update((current) => appendNotice({
          ...current,
          input: remaining,
          cursor: Array.from(remaining).length,
          attachments: [...current.attachments, ...extracted.images],
        }, attachmentNotice(extracted.images.length, remaining.trim().length > 0), 'ok'))
        return
      }
    }

    if (text === '/exit' || text === '/quit') {
      exit(0)
      return
    }
    if (text === '/help') {
      update((current) => appendNotice(clearText(rememberInput(current, text)), HELP_TEXT, 'info'))
      return
    }
    if (text === '/history') {
      void showHistory()
      return
    }
    if (text === '/clear') {
      update(clearInput)
      void (async () => {
        try {
          await history.flush()
          await conversation.clear()
          history.useSession(conversation.snapshot.sessionId)
          update((current) => appendNotice(current, '已清空会话。', 'ok'))
        } catch (error) {
          update((current) => appendNotice(current, `[错误] ${errorText(error)}`, 'error'))
        }
      })()
      return
    }
    if (text === '/provider' || text.startsWith('/provider ')) {
      try {
        update((current) => appendNotice(
          clearText(current),
          handleProviderCommand(ctx, text.slice('/provider'.length)),
          'info',
        ))
      } catch (error) {
        update((current) => appendNotice(clearText(current), `[错误] ${errorText(error)}`, 'error'))
      }
      return
    }
    if (text.startsWith('/')) {
      update((current) => appendNotice(clearText(current), `未知命令：${text}。输入 /help 查看可用命令。`, 'warn'))
      return
    }

    const images = state.attachments
    update((current) => ({ ...clearInput(rememberInput(current, text)), scroll: 0 }))
    startBounce()
    void conversation.send(text, images)
      .then((outcome) => update((current) => applyTurnOutcome(current, outcome)))
      .catch((error: unknown) => update((current) => appendNotice(current, `[错误] ${errorText(error)}`, 'error')))
  }

  const onKey = (sequence: string, key: Key): void => {
    if (state.mode === 'history') {
      if (key.ctrl === true && key.name === 'd') {
        exit(0)
        return
      }
      if ((key.ctrl === true && key.name === 'c') || key.name === 'escape') {
        update(closeHistory)
        return
      }
      if (key.name === 'up') {
        update((current) => moveHistory(current, -1))
        return
      }
      if (key.name === 'down') {
        update((current) => moveHistory(current, 1))
        return
      }
      if (key.name === 'pageup') {
        update((current) => moveHistory(current, -5))
        return
      }
      if (key.name === 'pagedown') {
        update((current) => moveHistory(current, 5))
        return
      }
      if (key.name === 'return' || key.name === 'enter') {
        void openSelectedHistory()
        return
      }
      return
    }
    if (key.ctrl === true && key.name === 'c') {
      if (conversation.snapshot.status !== 'idle') {
        conversation.cancel()
      } else if (state.input.length > 0) {
        update(clearInput)
      } else {
        exit(0)
      }
      return
    }
    if (key.ctrl === true && key.name === 'd') {
      exit(0)
      return
    }
    if (key.name === 'escape') {
      if (conversation.snapshot.status !== 'idle') conversation.cancel()
      else update(clearInput)
      return
    }
    // Chat scrolling stays available while a turn is running.
    if (key.name === 'up') {
      if (key.ctrl === true) {
        if (state.status === 'idle') update(historyPrev)
      } else {
        update((current) => scrollBy(current, SCROLL_STEP))
      }
      return
    }
    if (key.name === 'down') {
      if (key.ctrl === true) {
        if (state.status === 'idle') update(historyNext)
      } else {
        update((current) => scrollBy(current, -SCROLL_STEP))
      }
      return
    }
    if (key.name === 'pageup') {
      update((current) => scrollBy(current, pageStep()))
      return
    }
    if (key.name === 'pagedown') {
      update((current) => scrollBy(current, -pageStep()))
      return
    }
    if (state.status !== 'idle') return
    if (key.name === 'return' || key.name === 'enter') {
      submit(state.input)
      return
    }
    if (key.name === 'backspace') {
      if (state.input.length === 0 && state.attachments.length > 0) {
        update(removeLastAttachment)
      } else {
        update(backspaceInput)
      }
      return
    }
    if (key.name === 'delete') {
      update(deleteInput)
      return
    }
    if (key.name === 'left') {
      update((current) => moveCursor(current, -1))
      return
    }
    if (key.name === 'right') {
      update((current) => moveCursor(current, 1))
      return
    }
    if (key.name === 'home') {
      update((current) => setCursor(current, 0))
      return
    }
    if (key.name === 'end') {
      update((current) => setCursor(current, Array.from(current.input).length))
      return
    }
    if (key.ctrl !== true && key.meta !== true && sequence.length > 0) {
      const printable = sequence.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
      if (printable.length > 0) update((current) => insertInput(current, printable))
    }
  }

  const onEnd = (): void => {
    exit(0)
  }

  const onResize = (): void => {
    scheduleDraw()
  }

  const onSignal = (): void => {
    exit(0)
  }

  const offConversation = conversation.subscribe({
    event: (event) => {
      history.append(event)
      update((current) => applySessionEvent(current, event))
    },
    state: (snapshot) => update((current) => applyConversationState(current, snapshot)),
  })

  emitKeypressEvents(input)
  if (interactive && tty?.setRawMode !== undefined) tty.setRawMode(true)
  input.resume()
  input.on('keypress', onKey)
  input.on('end', onEnd)
  process.stdout.on('resize', onResize)
  process.once('SIGTERM', onSignal)
  process.once('SIGINT', onSignal)

  if (interactive) output.write(`${ALT_ON}${HIDE_CURSOR}${HOME}${CLEAR_BELOW}`)
  draw()

  try {
    return await done
  } finally {
    offConversation()
    if (!closed) {
      closed = true
      cleanup()
    }
    await history.flush()
  }
}

/** Format a failure for a notice line. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Read a positive integer from an unknown property. */
function positive(value: unknown): number | undefined {
  return typeof value === 'number' && value > 0 ? Math.floor(value) : undefined
}

/** Structural check for a stream that can enter raw mode. */
function isTtyCapable(value: unknown): value is TtyCapable {
  return isRecord(value)
    && (value.setRawMode === undefined || typeof value.setRawMode === 'function')
}

/** Respect NO_COLOR and dumb terminals. */
function colorsEnabled(): boolean {
  return process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb'
}
