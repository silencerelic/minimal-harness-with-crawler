/**
 * ANSI frame renderer for the interactive TUI. It is a pure function of
 * `TuiState` and terminal dimensions, so layout can be tested without a TTY.
 * @module @agent-crawler/app/tui/render
 */

import type { TuiEntry, TuiState } from './state.ts'

/** Frame dimensions and presentation switches. */
export interface RenderOptions {
  readonly width: number
  readonly height: number
  /** Emit 24-bit ANSI colors. Disable for tests and `NO_COLOR`. */
  readonly color?: boolean
  /**
   * Skip the painted cursor and let the real terminal cursor (and its IME
   * preedit) sit at the input position.
   */
  readonly hardwareCursor?: boolean
}

const ESC = '\u001b['
const RESET = `${ESC}0m`

const C = {
  text: [212, 212, 212] as const,
  muted: [157, 157, 157] as const,
  faint: [122, 122, 122] as const,
  cyan: [127, 216, 207] as const,
  amber: [230, 179, 106] as const,
  green: [134, 201, 154] as const,
  red: [228, 128, 120] as const,
  border: [60, 60, 60] as const,
  userBorder: [74, 74, 74] as const,
  panelBg: [37, 37, 38] as const,
  userBg: [43, 43, 43] as const,
  inputBg: [30, 30, 30] as const,
  sendBg: [38, 70, 63] as const,
}

/**
 * Render one full frame, without cursor or alternate-screen control codes.
 * @param state - current TUI state.
 * @param options - terminal size and color switch.
 * @returns exactly `height` lines joined by `\n`.
 */
export function renderFrame(state: TuiState, options: RenderOptions): string {
  // Leave the last column free so writing a full line never triggers the
  // terminal's pending-wrap state before the newline.
  const width = Math.max(40, Math.floor(options.width) - 1)
  const height = Math.max(18, Math.floor(options.height))
  const color = options.color ?? true
  const hardwareCursor = options.hardwareCursor === true
  const headerHeight = 3
  const attachmentLines = state.mode === 'chat' && state.attachments.length > 0
    ? renderAttachments(state, width, color)
    : []
  const footerHeight = 5 + attachmentLines.length
  const transcriptHeight = Math.max(1, height - headerHeight - footerHeight)
  const entries = state.entries.length === 0
    ? [dim('  输入消息开始对话，/help 查看命令', color)]
    : renderEntries(state.entries, width, color)
  const visible = windowLines(entries, transcriptHeight, state.scroll)

  const lines: string[] = []
  lines.push(renderHeader(state, width, color))
  lines.push(renderHintLine(state, width, color))
  lines.push(paint('─'.repeat(width), C.border, color))

  if (state.mode === 'history') {
    lines.push(...renderHistoryList(state, width, transcriptHeight, color))
    lines.push(...renderHistoryInput(width, color))
    lines.push(renderHistoryHint(state, width, color))
    lines.push(renderStatus(state, width, color))
    return lines.join('\n')
  }

  for (let index = 0; index < transcriptHeight; index++) {
    lines.push(visible[index] ?? '')
  }

  lines.push(...attachmentLines)
  lines.push(...renderInput(state, width, color, hardwareCursor))
  lines.push(renderFooterHint(state, width, color))
  lines.push(renderStatus(state, width, color))
  return lines.join('\n')
}

/**
 * Terminal cursor position for the input, used to show IME preedit in place.
 * Coordinates are 1-indexed; the middle row of the input box is `height - 3`.
 * @param state - current state.
 * @param options - terminal dimensions (without the reserved last column).
 * @returns the cursor cell, or undefined while a turn is busy.
 */
export function inputCursorPosition(
  state: TuiState,
  options: { readonly width: number; readonly height: number },
): { readonly row: number; readonly col: number } | undefined {
  if (state.status !== 'idle') return undefined
  const width = Math.max(40, Math.floor(options.width) - 1)
  const height = Math.max(18, Math.floor(options.height))
  const sendWidth = width >= 72 ? displayWidth(' ↵ 发送 ') : 0
  const valueWidth = Math.max(4, width - 6 - sendWidth)
  const window = inputWindow(state, valueWidth)
  const maxCol = Math.max(5, width - 2 - sendWidth)
  const col = Math.min(maxCol, 5 + (window.start > 0 ? 1 : 0) + displayWidth(window.before))
  return { row: height - 3, col }
}

/** Remove terminal control sequences and disallowed control characters. */
export function sanitizeText(text: string): string {
  return text
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
}

/** Display width in terminal cells (CJK and emoji count as two). */
export function displayWidth(text: string): number {
  let width = 0
  for (const ch of stripAnsi(text)) width += charWidth(ch)
  return width
}

/** Remove SGR/CSI sequences emitted by this renderer. */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
}

/** Wrap sanitized text by display width, preserving explicit newlines. */
export function wrapText(text: string, width: number): string[] {
  const limit = Math.max(1, Math.floor(width))
  const lines: string[] = []
  for (const paragraph of sanitizeText(text).split('\n')) {
    let line = ''
    let used = 0
    for (const raw of paragraph) {
      const ch = raw === '\t' ? '    ' : raw
      const chWidth = displayWidth(ch)
      if (used + chWidth > limit && line.length > 0) {
        lines.push(line.trimEnd())
        line = ''
        used = 0
      }
      line += ch
      used += chWidth
    }
    lines.push(line.trimEnd())
  }
  return lines.length === 0 ? [''] : lines
}

/** Truncate one line to a display width, adding an ellipsis when needed. */
export function truncateToWidth(text: string, width: number): string {
  const limit = Math.max(0, Math.floor(width))
  if (displayWidth(text) <= limit) return text
  if (limit === 0) return ''
  let out = ''
  let used = 0
  for (const ch of text) {
    const w = charWidth(ch)
    if (used + w > limit - 1) break
    out += ch
    used += w
  }
  return `${out}…`
}

/** Pad a plain string to an exact display width. */
function padToWidth(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)))
}

/** One styled segment. */
function paint(text: string, rgb: readonly [number, number, number], color: boolean): string {
  if (!color || text.length === 0) return text
  return `${ESC}38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}${RESET}`
}

/** Bold text, optionally colored first. */
function bold(text: string, color: boolean): string {
  return color && text.length > 0 ? `${ESC}1m${text}${RESET}` : text
}

/** Dim text. */
function dim(text: string, color: boolean): string {
  return color && text.length > 0 ? `${ESC}2m${text}${RESET}` : text
}

/** Paint a full-width line with a background, preserving inner SGR segments. */
function withBg(
  line: string,
  bg: readonly [number, number, number],
  width: number,
  color: boolean,
): string {
  const padded = line + ' '.repeat(Math.max(0, width - displayWidth(line)))
  if (!color) return padded
  const open = `${ESC}48;2;${bg[0]};${bg[1]};${bg[2]}m`
  return `${open}${padded.replaceAll(RESET, RESET + open)}${RESET}`
}

/** Header: brand and route on the first line, hints on the second. */
function renderHeader(state: TuiState, width: number, color: boolean): string {
  const status = state.mode === 'history'
    ? '历史对话'
    : state.status === 'idle' ? '就绪' : state.status === 'busy' ? '处理中' : '取消中'
  const tone = state.mode === 'history'
    ? C.cyan
    : state.status === 'idle' ? C.green : state.status === 'busy' ? C.amber : C.red
  const left = paint('● ', C.cyan, color) + bold('acd', color) + dim('  agent-crawler-demo', color)
  const route = `${state.route.provider}/${state.route.model}`
  const chip = ` ${route}  ·  ${status} `
  const right = withBg(
    paint(` ${route}  ·  `, C.muted, color) + paint(status, tone, color) + ' ',
    C.panelBg,
    displayWidth(chip),
    color,
  )
  return splitLineAnsi(left, right, width)
}

/** Hints under the header. */
function renderHintLine(state: TuiState, width: number, color: boolean): string {
  if (state.mode === 'history') {
    const left = dim('↑/↓ 选择 · PgUp/PgDn 翻页 · Enter 打开 · Esc 返回', color)
    return splitLineAnsi(left, dim(`Session ${shortId(state.sessionId)}`, color), width)
  }
  const left = dim('/help 帮助 · /clear 清空 · /exit 退出 · Ctrl+C 取消/退出', color)
  const right = state.scroll > 0
    ? paint(`↑ 历史 ${state.scroll} 行 · ↓ 返回底部`, C.amber, color)
    : dim(`Session ${shortId(state.sessionId)}`, color)
  return splitLineAnsi(left, right, width)
}

/** Status bar at the bottom. */
function renderStatus(state: TuiState, width: number, color: boolean): string {
  if (state.mode === 'history') {
    const left = paint('● ', C.cyan, color)
      + paint('历史对话', C.cyan, color)
      + dim(`  ·  ${state.historyItems.length} 条记录`, color)
    const right = dim('↑↓ 选择 · Enter 打开 · Esc 返回', color)
    return splitLineAnsi(left, right, width)
  }
  const status = state.status === 'idle' ? '就绪' : state.status === 'busy' ? '处理中' : '取消中'
  const tone = state.status === 'idle' ? C.green : state.status === 'busy' ? C.amber : C.red
  const left = paint('● ', tone, color)
    + paint(`${state.route.provider}/${state.route.model}`, C.muted, color)
    + dim('  ·  ', color)
    + paint(status, tone, color)
  const right = dim(`Session ${shortId(state.sessionId)}  ·  内存会话`, color)
  return splitLineAnsi(left, right, width)
}

/** Footer hint between the input and status bar. */
function renderFooterHint(state: TuiState, width: number, color: boolean): string {
  const pending = state.status === 'idle' ? '待处理 0' : '待处理 1'
  const left = state.attachments.length > 0
    ? dim('Enter 发送 · Backspace 移除最后一张 · Esc 清空', color)
    : dim('Enter 发送 · Esc 取消 · ↑↓ 滚动 · PgUp/PgDn 翻页', color)
  return splitLineAnsi(left, dim(pending, color), width)
}

/** Attachment chips shown between the transcript and the input box. */
function renderAttachments(state: TuiState, width: number, color: boolean): string[] {
  const chips = state.attachments.map((image, index) => {
    const name = image.name ?? image.mediaType
    return `${paint(`▣ ${index + 1}`, C.cyan, color)} ${paint(name, C.text, color)}`
  })
  const hint = dim('  Backspace 移除最后一张', color)
  return [truncateAnsi(` ${chips.join(dim('   ', color))}${hint}`, width)]
}

/** History picker list, windowed around the current selection. */
function renderHistoryList(state: TuiState, width: number, height: number, color: boolean): string[] {
  const cardWidth = Math.max(30, Math.min(width - 2, 90))
  const contentWidth = cardWidth - 4
  const rowsCount = Math.max(1, height - 2)
  const total = state.historyItems.length
  let start = 0
  if (total > rowsCount) {
    start = Math.max(0, Math.min(total - rowsCount, state.historySelection - Math.floor(rowsCount / 2)))
  }
  const rows = state.historyItems.slice(start, start + rowsCount)
  const lines: string[] = []
  const header = '历史对话'
  const fill = Math.max(0, cardWidth - displayWidth(header) - 5)
  lines.push(withBg(paint(`╭─ ${header} ${'─'.repeat(fill)}╮`, C.cyan, color), C.panelBg, cardWidth, color))

  if (total === 0) {
    lines.push(withBg(
      `${paint('│', C.border, color)} ${padToWidth(paint('暂无历史对话', C.faint, color), contentWidth)} ${paint('│', C.border, color)}`,
      C.panelBg,
      cardWidth,
      color,
    ))
  } else {
    rows.forEach((item, offset) => {
      const index = start + offset
      const selected = index === state.historySelection
      const marker = selected ? paint('▸', C.cyan, color) : ' '
      const time = paint(formatHistoryTime(item.updatedAt), C.muted, color)
      const count = paint(`${item.messages} 条`, C.faint, color)
      const countWidth = displayWidth(`${item.messages} 条`)
      const titleWidth = Math.max(4, contentWidth - 2 - 11 - 2 - countWidth - 1)
      const title = paint(padToWidth(truncateToWidth(item.title, titleWidth), titleWidth), selected ? C.text : C.muted, color)
      const body = `${marker} ${time}  ${title} ${count}`
      lines.push(withBg(
        `${paint('│', C.border, color)} ${body} ${paint('│', C.border, color)}`,
        C.panelBg,
        cardWidth,
        color,
      ))
    })
  }
  lines.push(withBg(paint(`╰${'─'.repeat(cardWidth - 2)}╯`, C.cyan, color), C.panelBg, cardWidth, color))

  const out = lines.map((line) => `  ${line}`)
  while (out.length < height) out.push('')
  return out.slice(0, height)
}

/** Footer box shown while the history picker is open. */
function renderHistoryInput(width: number, color: boolean): string[] {
  const border = (text: string): string => paint(text, C.cyan, color)
  const inner = Math.max(1, width - 2)
  const hint = ' ↑/↓ 选择 · Enter 打开 · Esc 返回'
  const text = padToWidth(hint, Math.max(1, width - 4))
  return [
    withBg(border(`╭${'─'.repeat(inner)}╮`), C.inputBg, width, color),
    withBg(`${border('│')} ${paint(text, C.text, color)} ${border('│')}`, C.inputBg, width, color),
    withBg(border(`╰${'─'.repeat(inner)}╯`), C.inputBg, width, color),
  ]
}

/** Hint under the history box. */
function renderHistoryHint(state: TuiState, width: number, color: boolean): string {
  const left = dim('历史文件目录：data/acd爬取对话历史', color)
  const right = dim(`${state.historyItems.length} 条`, color)
  return splitLineAnsi(left, right, width)
}

/** Compact MM-DD HH:mm label for the picker. */
function formatHistoryTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '--'
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Input box plus its two borders. */
function renderInput(state: TuiState, width: number, color: boolean, hardwareCursor: boolean): string[] {
  const bounce = Math.max(0, Math.min(1, state.bounce))
  const borderColor = bounce > 0.45
    ? C.cyan
    : state.status === 'cancelling'
      ? C.red
      : state.status === 'busy'
        ? C.amber
        : C.border
  const border = (text: string): string => paint(text, borderColor, color)
  const inner = Math.max(1, width - 2)
  const heavy = bounce > 0.45
  const top = border(`${heavy ? '╔' : '╭'}${(heavy ? '═' : '─').repeat(inner)}${heavy ? '╗' : '╮'}`)
  const bottom = border(`${heavy ? '╚' : '╰'}${(heavy ? '═' : '─').repeat(inner)}${heavy ? '╝' : '╯'}`)

  const send = width >= 72 ? ' ↵ 发送 ' : ''
  const sendWidth = displayWidth(send)
  const valueWidth = Math.max(4, width - 6 - sendWidth)
  const prompt = paint('> ', C.cyan, color)

  let body: string
  if (state.status === 'idle') {
    body = renderInputValue(state, valueWidth, color, !hardwareCursor)
  } else {
    const label = state.status === 'busy' ? '处理中…' : '正在取消…'
    body = paint(label, state.status === 'busy' ? C.amber : C.red, color)
  }
  const padded = padToWidth(body, valueWidth)
  const sendStyled = send.length > 0 ? withBg(paint(send, C.cyan, color), C.sendBg, sendWidth, color) : ''
  const middle = withBg(`${border('│')} ${prompt}${padded}${sendStyled} ${border('│')}`, C.inputBg, width, color)
  return [
    withBg(top, C.inputBg, width, color),
    truncateAnsi(middle, width),
    withBg(bottom, C.inputBg, width, color),
  ]
}

/** One horizontal input window kept around the cursor. */
interface InputWindow {
  readonly start: number
  readonly end: number
  readonly before: string
  readonly at: string
  readonly after: string
}

/** Compute the visible input window, trimming from the left when needed. */
function inputWindow(state: TuiState, available: number): InputWindow {
  const chars = Array.from(state.input)
  const cursor = state.cursor
  let start = 0
  while (start < cursor && displayWidth(chars.slice(start, cursor).join('')) > available - 1) start++
  let end = chars.length
  while (end > cursor && displayWidth(chars.slice(start, end).join('')) > available) end--
  return {
    start,
    end,
    before: chars.slice(start, cursor).join(''),
    at: chars[cursor] ?? '',
    after: chars.slice(cursor + 1, end).join(''),
  }
}

/** Render the editable input, showing the cursor and horizontal window. */
function renderInputValue(state: TuiState, available: number, color: boolean, cursorVisible: boolean): string {
  if (state.input.length === 0) {
    // With the hardware cursor the first cell belongs to the IME, so keep the
    // placeholder one cell to the right instead of under the composition text.
    return paint(cursorVisible ? '输入消息…' : ' 输入消息…', C.faint, color)
      + (cursorVisible ? cursorGlyph(color) : '')
  }

  const window = inputWindow(state, available)
  const prefix = window.start > 0 ? '…' : ''
  const suffix = window.end < Array.from(state.input).length ? '…' : ''
  const cursorText = cursorVisible
    ? (window.at.length > 0 ? inverse(window.at, color) : cursorGlyph(color))
    : window.at
  return paint(`${prefix}${window.before}`, C.text, color)
    + cursorText
    + paint(`${window.after}${suffix}`, C.text, color)
}

/** Cursor block used at the end of the input. */
function cursorGlyph(color: boolean): string {
  return color ? `${ESC}7m ${RESET}` : '|'
}

/** Inverse-video cursor over one existing character. */
function inverse(text: string, color: boolean): string {
  return color ? `${ESC}7m${text}${RESET}` : text
}

/** Render transcript entries, separated by one blank line. */
function renderEntries(entries: readonly TuiEntry[], width: number, color: boolean): string[] {
  const lines: string[] = []
  for (const entry of entries) {
    if (lines.length > 0) lines.push('')
    lines.push(...renderEntry(entry, width, color))
  }
  return lines
}

/** Render one transcript entry. */
function renderEntry(entry: TuiEntry, width: number, color: boolean): string[] {
  switch (entry.kind) {
    case 'user': {
      return renderUserBubble(entry.text, width, color)
    }
    case 'assistant': {
      return renderAssistant(entry.text, width, color)
    }
    case 'tool': {
      return renderTool(entry, width, color)
    }
    case 'notice': {
      return renderNotice(entry.text, entry.tone, width, color)
    }
    default: {
      const never: never = entry
      return never
    }
  }
}

/** Right-aligned rounded user bubble. */
function renderUserBubble(text: string, width: number, color: boolean): string[] {
  const maxContent = Math.max(12, Math.min(width - 12, 64))
  const wrapped = wrapText(text, maxContent)
  const inner = Math.min(maxContent, Math.max(...wrapped.map((line) => displayWidth(line)))) + 2
  const boxWidth = inner + 2
  const leftPad = Math.max(1, width - boxWidth - 1)
  const border = (s: string): string => paint(s, C.userBorder, color)
  const lines = [withBg(border(`╭${'─'.repeat(inner)}╮`), C.userBg, boxWidth, color)]
  for (const line of wrapped) {
    lines.push(withBg(`${border('│')} ${padToWidth(paint(line, C.text, color), inner - 2)} ${border('│')}`, C.userBg, boxWidth, color))
  }
  lines.push(withBg(border(`╰${'─'.repeat(inner)}╯`), C.userBg, boxWidth, color))
  return lines.map((line) => ' '.repeat(leftPad) + line)
}

/** One styled run inside an assistant line. */
interface Segment {
  readonly text: string
  readonly style: 'text' | 'bold' | 'code' | 'dim'
}

/** Maximum width of an assistant card. */
const ASSISTANT_CARD_MAX = 100
/** Maximum width of a tool card. */
const TOOL_CARD_MAX = 96
/** Result lines shown in a generic tool card before folding. */
const GENERIC_TOOL_LINES = 6

/** Framed assistant reply with light Markdown formatting. */
function renderAssistant(text: string, width: number, color: boolean): string[] {
  const cardWidth = Math.max(24, Math.min(width - 2, ASSISTANT_CARD_MAX))
  const inner = Math.max(4, cardWidth - 4)
  const body = formatAssistantBody(text, inner, color)
  const fill = Math.max(0, cardWidth - displayWidth('╭─ ● 助手 ') - 1)
  const top = paint('╭─ ', C.border, color)
    + paint('● ', C.cyan, color)
    + paint('助手 ', C.muted, color)
    + paint(`${'─'.repeat(fill)}╮`, C.border, color)
  const bottom = paint(`╰${'─'.repeat(cardWidth - 2)}╯`, C.border, color)
  const rows = (body.length > 0 ? body : ['']).map((line) =>
    paint('│', C.border, color) + ' '
    + line + ' '.repeat(Math.max(0, inner - displayWidth(line))) + ' '
    + paint('│', C.border, color))
  return [top, ...rows, bottom].map((line) => `  ${line}`)
}

/**
 * Format assistant Markdown into styled lines that fit `width`.
 * Supports headings, lists, quotes, fenced code, tables, bold, and inline code.
 */
function formatAssistantBody(text: string, width: number, color: boolean): string[] {
  const limit = Math.max(4, Math.floor(width))
  const out: string[] = []
  let fence: string | undefined

  for (const rawLine of sanitizeText(text).split('\n')) {
    const line = rawLine.replace(/[ \t]+$/, '')
    const fenceMarker = /^\s*```\s*(.*)$/.exec(line)
    if (fenceMarker !== null) {
      if (fence === undefined) {
        fence = fenceMarker[1]!.trim()
        out.push(paint(`╌ ${fence.length > 0 ? fence : 'code'}`, C.faint, color))
      } else {
        fence = undefined
      }
      continue
    }
    if (fence !== undefined) {
      for (const wrapped of wrapText(line, Math.max(4, limit - 2))) {
        out.push(wrapped.length > 0 ? paint(`  ${wrapped}`, C.muted, color) : '')
      }
      continue
    }
    if (line.trim().length === 0) {
      if (out.length > 0 && out.at(-1) !== '') out.push('')
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading !== null) {
      const marker = heading[1]!.length <= 2 ? '▌ ' : ''
      const segments = parseInline(heading[2]!).map((segment) =>
        segment.style === 'text' ? { text: segment.text, style: 'bold' as const } : segment)
      wrapSegments(segments, Math.max(4, limit - displayWidth(marker))).forEach((segmentsLine, index) => {
        const lead = index === 0 ? paint(marker, C.cyan, color) : ' '.repeat(displayWidth(marker))
        out.push(lead + renderSegments(segmentsLine, color))
      })
      continue
    }

    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      out.push(paint('─'.repeat(limit), C.border, color))
      continue
    }

    const unordered = /^(\s*)[-*+]\s+(.*)$/.exec(line)
    const ordered = /^(\s*)(\d{1,3})[.)]\s+(.*)$/.exec(line)
    if (unordered !== null || ordered !== null) {
      const indent = Math.min(6, (unordered ?? ordered)![1]!.length)
      const marker = unordered !== null ? '• ' : `${ordered![2]}. `
      const content = unordered !== null ? unordered[2]! : ordered![3]!
      const prefixWidth = indent + displayWidth(marker)
      const wrapped = wrapSegments(parseInline(content), Math.max(4, limit - prefixWidth))
      wrapped.forEach((segmentsLine, index) => {
        const lead = index === 0
          ? ' '.repeat(indent) + paint(marker, C.cyan, color)
          : ' '.repeat(prefixWidth)
        out.push(lead + renderSegments(segmentsLine, color))
      })
      continue
    }

    const quote = /^\s*>\s?(.*)$/.exec(line)
    if (quote !== null) {
      for (const segmentsLine of wrapSegments(parseInline(quote[1]!), Math.max(4, limit - 2))) {
        const toned = segmentsLine.map((segment) =>
          segment.style === 'text' ? { text: segment.text, style: 'dim' as const } : segment)
        out.push(dim('▏ ', color) + renderSegments(toned, color))
      }
      continue
    }

    const table = /^\s*\|(.+)\|\s*$/.exec(line)
    if (table !== null) {
      const cells = table[1]!.split('|').map((cell) => cell.trim())
      if (cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell))) {
        out.push(paint('─'.repeat(limit), C.border, color))
        continue
      }
      const joined = cells.filter((cell) => cell.length > 0).join(' │ ')
      for (const segmentsLine of wrapSegments(parseInline(joined), limit)) {
        const toned = segmentsLine.map((segment) =>
          segment.style === 'text' ? { text: segment.text, style: 'dim' as const } : segment)
        out.push(renderSegments(toned, color))
      }
      continue
    }

    for (const segmentsLine of wrapSegments(parseInline(line), limit)) {
      out.push(renderSegments(segmentsLine, color))
    }
  }

  while (out.length > 0 && out.at(-1) === '') out.pop()
  return out
}

/** Split one line into text, bold, and inline-code runs. */
function parseInline(text: string): Segment[] {
  const segments: Segment[] = []
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) segments.push({ text: text.slice(last, match.index), style: 'text' })
    const token = match[0]
    if (token.startsWith('**')) {
      segments.push({ text: token.slice(2, -2), style: 'bold' })
    } else {
      segments.push({ text: token.slice(1, -1), style: 'code' })
    }
    last = pattern.lastIndex
  }
  if (last < text.length) segments.push({ text: text.slice(last), style: 'text' })
  return segments
}

/** Wrap styled runs at a display width, trimming wrapped edges. */
function wrapSegments(segments: readonly Segment[], width: number): Segment[][] {
  const limit = Math.max(1, Math.floor(width))
  const lines: Segment[][] = [[]]
  let used = 0
  for (const segment of segments) {
    for (const char of segment.text) {
      const text = char === '\t' ? '    ' : char
      for (const piece of text) {
        const pieceWidth = charWidth(piece)
        if (used + pieceWidth > limit && used > 0) {
          lines.push([])
          used = 0
        }
        appendSegment(lines[lines.length - 1]!, piece, segment.style)
        used += pieceWidth
      }
    }
  }
  return lines.map((line, index) => trimSegments(line, index > 0, true))
}

/** Append one run, merging it with an adjacent run of the same style. */
function appendSegment(line: Segment[], text: string, style: Segment['style']): void {
  const last = line.at(-1)
  if (last !== undefined && last.style === style) {
    line[line.length - 1] = { text: last.text + text, style }
  } else {
    line.push({ text, style })
  }
}

/** Trim leading and/or trailing spaces from a styled line. */
function trimSegments(segments: readonly Segment[], trimStart: boolean, trimEnd: boolean): Segment[] {
  const chars: { readonly text: string; readonly style: Segment['style'] }[] = []
  for (const segment of segments) {
    for (const ch of segment.text) chars.push({ text: ch, style: segment.style })
  }
  let start = 0
  let end = chars.length
  while (trimStart && start < end && chars[start]!.text === ' ') start++
  while (trimEnd && end > start && chars[end - 1]!.text === ' ') end--
  const out: Segment[] = []
  for (let index = start; index < end; index++) {
    appendSegment(out, chars[index]!.text, chars[index]!.style)
  }
  return out
}

/** Render styled runs with ANSI colors. */
function renderSegments(segments: readonly Segment[], color: boolean): string {
  return segments.map((segment) => {
    switch (segment.style) {
      case 'bold': return color ? `${ESC}1m${paint(segment.text, C.text, color)}${RESET}` : segment.text
      case 'code': return paint(segment.text, C.cyan, color)
      case 'dim': return dim(segment.text, color)
      case 'text': return paint(segment.text, C.text, color)
      default: {
        const never: never = segment.style
        return never
      }
    }
  }).join('')
}

/** Rounded tool card: structured for crawl_topic, generic otherwise. */
function renderTool(entry: Extract<TuiEntry, { kind: 'tool' }>, width: number, color: boolean): string[] {
  if (entry.name === 'crawl_topic' && entry.status !== 'running') {
    const crawl = parseCrawlResult(sanitizeText(entry.body))
    if (crawl !== undefined) return renderCrawlCard(entry, crawl, width, color)
  }
  return renderGenericTool(entry, width, color)
}

/** Parsed `crawl_topic` result. */
interface CrawlCardData {
  readonly topic: string
  readonly pages: number
  readonly queries: string
  readonly failures: number
  readonly dataset: string
  readonly sources: readonly { readonly title: string; readonly url: string }[]
}

/** Parse the model-facing crawl summary into aligned card fields. */
function parseCrawlResult(text: string): CrawlCardData | undefined {
  const lines = text.split('\n')
  const head = lines[0] === undefined
    ? null
    : /^Crawled (\d+) page\(s\) for "(.*)"\.$/.exec(lines[0])
  if (head === null) return undefined

  const sources: { title: string; url: string }[] = []
  let dataset = ''
  let queries = ''
  let failures = 0
  let readingSources = false

  for (const line of lines.slice(1)) {
    if (line === 'Sources:') {
      readingSources = true
      continue
    }
    if (readingSources) {
      const item = /^\d+\. (.*)$/.exec(line)
      if (item !== null) {
        sources.push({ title: item[1]!, url: '' })
        continue
      }
      const url = /^\s{3}(\S.*)$/.exec(line)
      const last = sources.at(-1)
      if (url !== null && last !== undefined) {
        sources[sources.length - 1] = { title: last.title, url: url[1]! }
      }
      continue
    }
    if (line.startsWith('Dataset: ')) {
      dataset = line.slice('Dataset: '.length)
      continue
    }
    if (line.startsWith('Queries: ')) {
      queries = line.slice('Queries: '.length)
      continue
    }
    if (line.startsWith('Failures: ')) {
      const value = Number(line.slice('Failures: '.length))
      if (Number.isInteger(value)) failures = value
    }
  }

  return { topic: head[2]!, pages: Number(head[1]), queries, failures, dataset, sources }
}

/** Crawl result card with aligned fields and a numbered source list. */
function renderCrawlCard(
  entry: Extract<TuiEntry, { kind: 'tool' }>,
  data: CrawlCardData,
  width: number,
  color: boolean,
): string[] {
  const cardWidth = Math.max(24, Math.min(width - 2, TOOL_CARD_MAX))
  const inner = Math.max(4, cardWidth - 4)
  const tone = entry.status === 'error' ? C.red : C.green
  const marker = entry.status === 'error' ? '×' : '●'
  const topic = truncateToWidth(
    data.topic,
    Math.max(4, cardWidth - displayWidth(`╭─ ${marker} crawl_topic · `) - 3),
  )
  const fill = Math.max(0, cardWidth - displayWidth(`╭─ ${marker} crawl_topic · ${topic} `) - 1)
  const top = paint(`╭─ ${marker} `, tone, color)
    + paint('crawl_topic', C.text, color)
    + paint(` · ${topic} `, C.muted, color)
    + paint(`${'─'.repeat(fill)}╮`, tone, color)
  const bottom = paint(`╰${'─'.repeat(cardWidth - 2)}╯`, tone, color)

  const rows: string[] = []
  const fields: { readonly label: string; readonly value: string; readonly rgb: readonly [number, number, number] }[] = [
    { label: '页面', value: `${data.pages} 页`, rgb: C.text },
  ]
  if (data.queries.length > 0) fields.push({ label: '查询', value: data.queries, rgb: C.muted })
  if (data.failures > 0) fields.push({ label: '失败', value: `${data.failures}`, rgb: C.amber })
  if (data.dataset.length > 0) fields.push({ label: '数据集', value: data.dataset, rgb: C.cyan })

  const labelWidth = Math.max(...fields.map((field) => displayWidth(field.label)))
  for (const field of fields) {
    const label = paint(padToWidth(field.label, labelWidth), C.muted, color)
    const valueWidth = Math.max(4, inner - labelWidth - 2)
    wrapText(field.value, valueWidth).forEach((part, index) => {
      rows.push(index === 0
        ? `${label}  ${paint(part, field.rgb, color)}`
        : `${' '.repeat(labelWidth + 2)}${paint(part, field.rgb, color)}`)
    })
  }

  if (data.sources.length > 0) {
    rows.push('')
    rows.push(paint(`来源 · ${data.sources.length}`, C.muted, color))
    data.sources.forEach((source, index) => {
      const prefix = `${index + 1}. `
      const indent = ' '.repeat(displayWidth(prefix))
      const textWidth = Math.max(4, inner - displayWidth(prefix))
      wrapText(source.title, textWidth).forEach((part, lineIndex) => {
        rows.push(lineIndex === 0
          ? paint(prefix, C.cyan, color) + paint(part, C.text, color)
          : indent + paint(part, C.text, color))
      })
      if (source.url.length > 0) {
        for (const part of wrapText(source.url, textWidth)) {
          rows.push(indent + paint(part, C.faint, color))
        }
      }
    })
  }

  return [
    top,
    ...rows.map((row) => `${paint('│', tone, color)} ${padToWidth(row, inner)} ${paint('│', tone, color)}`),
    bottom,
  ].map((line) => `  ${line}`)
}

/** Rounded tool card with a status marker and a short result excerpt. */
function renderGenericTool(entry: Extract<TuiEntry, { kind: 'tool' }>, width: number, color: boolean): string[] {
  const marker = entry.status === 'running' ? '◌' : entry.status === 'ok' ? '●' : '×'
  const tone = entry.status === 'running' ? C.amber : entry.status === 'ok' ? C.green : C.red
  const cardWidth = Math.max(20, Math.min(width - 2, TOOL_CARD_MAX))
  const inner = cardWidth - 4
  const source = entry.status === 'running' || entry.body.length === 0 ? entry.summary : entry.body
  const wrapped = wrapText(source.length > 0 ? source : '等待结果…', Math.max(8, inner))
  const shown = wrapped.slice(0, GENERIC_TOOL_LINES)
  if (wrapped.length > shown.length) shown.push(dim('…', color))
  const headerText = entry.detail.length > 0 ? `${entry.name}  ${entry.detail}` : entry.name
  const header = truncateToWidth(headerText, Math.max(4, cardWidth - 6))
  const fill = Math.max(0, cardWidth - displayWidth(header) - 7)
  const top = withBg(paint(`╭─ ${marker} ${header} ${'─'.repeat(fill)}╮`, tone, color), C.panelBg, cardWidth, color)
  const body = shown.map((line) => {
    const text = padToWidth(paint(line, C.muted, color), inner)
    return withBg(`${paint('│', tone, color)} ${text} ${paint('│', tone, color)}`, C.panelBg, cardWidth, color)
  })
  const bottom = withBg(paint(`╰${'─'.repeat(cardWidth - 2)}╯`, tone, color), C.panelBg, cardWidth, color)
  return [top, ...body, bottom].map((line) => `  ${line}`)
}

/** One notice line with a tone marker. */
function renderNotice(text: string, tone: 'info' | 'ok' | 'warn' | 'error', width: number, color: boolean): string[] {
  const marker = tone === 'ok' ? '✓' : tone === 'error' ? '×' : tone === 'warn' ? '!' : '·'
  const rgb = tone === 'ok' ? C.green : tone === 'error' ? C.red : tone === 'warn' ? C.amber : C.faint
  return wrapText(text, Math.max(10, width - 4)).map((line, index) => index === 0
    ? `  ${paint(marker, rgb, color)} ${paint(line, rgb, color)}`
    : `    ${paint(line, rgb, color)}`)
}

/** Top-align short transcripts, then scroll from the bottom once they overflow. */
function windowLines(lines: readonly string[], height: number, scroll: number): string[] {
  if (lines.length === 0) return new Array(height).fill('')
  if (lines.length <= height) return [...lines, ...new Array(height - lines.length).fill('')]
  const maxStart = Math.max(0, lines.length - height)
  const start = Math.max(0, maxStart - Math.max(0, scroll))
  return lines.slice(start, start + height)
}

/** Compose a line with ANSI-aware left/right segments. */
function splitLineAnsi(left: string, right: string, width: number): string {
  const leftText = truncateAnsi(left, width)
  const leftWidth = displayWidth(leftText)
  const room = Math.max(0, width - leftWidth)
  const rightText = truncateAnsi(right, room)
  const gap = Math.max(1, width - leftWidth - displayWidth(rightText))
  return truncateAnsi(`${leftText}${' '.repeat(gap)}${rightText}`, width)
}

/** Truncate a line containing ANSI sequences. */
function truncateAnsi(text: string, width: number): string {
  if (displayWidth(text) <= width) return text
  const plain = text.replace(/\u001b\[[0-9;]*m/g, '')
  return truncateToWidth(plain, width)
}

/** Short session label for headers. */
function shortId(value: string): string {
  return value.length <= 8 ? value : value.slice(0, 8)
}

/** Width of one code point in terminal cells. */
function charWidth(ch: string): number {
  const cp = ch.codePointAt(0)
  if (cp === undefined) return 0
  if (cp === 0x200d || (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x1ab0 && cp <= 0x1aff)) return 0
  if (cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a
    || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f300 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3fffd))) return 2
  return 1
}
