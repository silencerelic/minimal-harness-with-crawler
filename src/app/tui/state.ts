/**
 * Pure TUI state projection. Session events and controller state are folded
 * into one immutable snapshot that the renderer can draw at any terminal size.
 * @module @agent-crawler/app/tui/state
 */

import type { ContentBlock, ImageBlock, ModelRoute } from '../../core/llm/index.ts'
import type { SessionEvent } from '../../core/session/index.ts'
import type { ConversationSnapshot, ConversationStatus, TurnOutcome } from '../conversation.ts'
import type { HistorySummary } from '../history.ts'

/** Visual state of one tool card. */
export type ToolStatus = 'running' | 'ok' | 'error'

/** Tone of a local notice line. */
export type NoticeTone = 'info' | 'ok' | 'warn' | 'error'

/** One transcript entry. */
export type TuiEntry =
  | { readonly kind: 'user'; readonly text: string }
  | { readonly kind: 'assistant'; readonly text: string }
  | {
    readonly kind: 'tool'
    readonly callId: string
    readonly name: string
    readonly detail: string
    readonly status: ToolStatus
    /** First lines of the result, shown in generic tool cards. */
    readonly summary: string
    /** Bounded result excerpt used by structured cards such as crawl_topic. */
    readonly body: string
  }
  | { readonly kind: 'notice'; readonly text: string; readonly tone: NoticeTone }

/** Everything the renderer needs for one frame. */
export interface TuiState {
  readonly mode: 'chat' | 'history'
  readonly historyItems: readonly HistorySummary[]
  readonly historySelection: number
  readonly entries: readonly TuiEntry[]
  readonly input: string
  /** Images attached to the next submitted message. */
  readonly attachments: readonly ImageBlock[]
  /** Cursor position measured in Unicode code points. */
  readonly cursor: number
  readonly history: readonly string[]
  /** `-1` means the draft input, otherwise an index into `history`. */
  readonly historyIndex: number
  readonly draft: string
  readonly status: ConversationStatus
  readonly route: ModelRoute
  readonly sessionId: string
  /** Lines scrolled up from the bottom. */
  readonly scroll: number
  /** `0` is settled, larger values drive the input-box bounce. */
  readonly bounce: number
}

/** Maximum transcript entries kept in memory. */
const MAX_ENTRIES = 500
/** Maximum remembered input lines. */
const MAX_HISTORY = 100
/** Result excerpt lines kept per tool entry for structured cards. */
const TOOL_BODY_LINES = 40
/** Character cap for a tool result excerpt. */
const TOOL_BODY_CHARS = 4_000

/** Build the initial state from the controller snapshot. */
export function createTuiState(snapshot: ConversationSnapshot): TuiState {
  return {
    mode: 'chat',
    historyItems: [],
    historySelection: 0,
    entries: [],
    input: '',
    attachments: [],
    cursor: 0,
    history: [],
    historyIndex: -1,
    draft: '',
    status: snapshot.status,
    route: snapshot.route,
    sessionId: snapshot.sessionId,
    scroll: 0,
    bounce: 0,
  }
}

/** Fold a controller state change into the TUI state. */
export function applyConversationState(state: TuiState, snapshot: ConversationSnapshot): TuiState {
  if (snapshot.sessionId !== state.sessionId) {
    return {
      ...state,
      mode: 'chat',
      historyItems: [],
      historySelection: 0,
      entries: [],
      input: '',
      attachments: [],
      cursor: 0,
      historyIndex: -1,
      draft: '',
      status: snapshot.status,
      route: snapshot.route,
      sessionId: snapshot.sessionId,
      scroll: 0,
    }
  }
  return { ...state, status: snapshot.status, route: snapshot.route }
}

/** Open the history picker with a fresh list. */
export function openHistory(state: TuiState, history: readonly HistorySummary[]): TuiState {
  return { ...state, mode: 'history', historyItems: history, historySelection: 0 }
}

/** Return from the history picker without changing the chat. */
export function closeHistory(state: TuiState): TuiState {
  return { ...state, mode: 'chat', historyItems: [], historySelection: 0 }
}

/** Move the history selection within bounds. */
export function moveHistory(state: TuiState, delta: number): TuiState {
  if (state.mode !== 'history' || state.historyItems.length === 0) return state
  const index = Math.max(0, Math.min(state.historyItems.length - 1, state.historySelection + delta))
  return { ...state, historySelection: index }
}

/** Fold one committed session event into the transcript. */
export function applySessionEvent(state: TuiState, event: SessionEvent): TuiState {
  switch (event.type) {
    case 'turn/start': {
      return { ...state, status: 'busy' }
    }
    case 'user/message': {
      return pushEntry(state, { kind: 'user', text: textOf(event.message.content) })
    }
    case 'assistant/message': {
      const text = textOf(event.message.content).trim()
      return text.length === 0 ? state : pushEntry(state, { kind: 'assistant', text })
    }
    case 'tool/call': {
      return pushEntry(state, {
        kind: 'tool',
        callId: event.callId,
        name: event.name,
        detail: formatArgs(event.args),
        status: 'running',
        summary: '等待结果…',
        body: '',
      })
    }
    case 'tool/result': {
      const text = textOf(event.message.content).trim()
      const summary = firstLines(text, 3, 240)
      const body = firstLines(text, TOOL_BODY_LINES, TOOL_BODY_CHARS)
      const status: ToolStatus = event.message.isError === true ? 'error' : 'ok'
      const index = findTool(state.entries, event.message.toolCallId)
      if (index < 0) {
        return pushEntry(state, {
          kind: 'tool',
          callId: event.message.toolCallId,
          name: 'tool',
          detail: '',
          status,
          summary,
          body,
        })
      }
      const entries = state.entries.slice()
      entries[index] = { ...entries[index] as Extract<TuiEntry, { kind: 'tool' }>, status, summary, body }
      return { ...state, entries }
    }
    case 'turn/end': {
      return { ...state, status: 'idle' }
    }
    default: {
      const never: never = event
      return never
    }
  }
}

/** Append the local completion notice for one submitted turn. */
export function applyTurnOutcome(state: TuiState, outcome: TurnOutcome): TuiState {
  if (outcome.status === 'completed') {
    return appendNotice(state, '本轮完成', 'ok')
  }
  if (outcome.status === 'cancelled') {
    return appendNotice(state, '本轮已取消', 'warn')
  }
  return appendNotice(state, `[错误] ${errorText(outcome.error)}`, 'error')
}

/** Append a one-off system line. */
export function appendNotice(state: TuiState, text: string, tone: NoticeTone = 'info'): TuiState {
  return pushEntry(state, { kind: 'notice', text, tone })
}

/** Append a submitted line to the input history. */
export function rememberInput(state: TuiState, text: string): TuiState {
  const value = text.trim()
  if (value.length === 0) return state
  const history = state.history.at(-1) === value
    ? state.history
    : [...state.history, value].slice(-MAX_HISTORY)
  return { ...state, history, historyIndex: -1, draft: '' }
}

/** Append one image to the pending attachments. */
export function attachImage(state: TuiState, image: ImageBlock): TuiState {
  return { ...state, attachments: [...state.attachments, image] }
}

/** Remove the most recently attached image. */
export function removeLastAttachment(state: TuiState): TuiState {
  if (state.attachments.length === 0) return state
  return { ...state, attachments: state.attachments.slice(0, -1) }
}

/** Insert text at the cursor, ignoring control characters. */
export function insertInput(state: TuiState, text: string): TuiState {
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
  if (clean.length === 0) return state
  const chars = charsOf(state.input)
  const inserted = charsOf(clean)
  chars.splice(state.cursor, 0, ...inserted)
  return { ...state, input: chars.join(''), cursor: state.cursor + inserted.length }
}

/** Delete the code point before the cursor. */
export function backspaceInput(state: TuiState): TuiState {
  if (state.cursor === 0) return state
  const chars = charsOf(state.input)
  chars.splice(state.cursor - 1, 1)
  return { ...state, input: chars.join(''), cursor: state.cursor - 1 }
}

/** Delete the code point under the cursor. */
export function deleteInput(state: TuiState): TuiState {
  const chars = charsOf(state.input)
  if (state.cursor >= chars.length) return state
  chars.splice(state.cursor, 1)
  return { ...state, input: chars.join('') }
}

/** Move the cursor by a number of code points. */
export function moveCursor(state: TuiState, delta: number): TuiState {
  const cursor = Math.max(0, Math.min(charsOf(state.input).length, state.cursor + delta))
  return { ...state, cursor }
}

/** Move the cursor to the start or end of the input. */
export function setCursor(state: TuiState, cursor: number): TuiState {
  return { ...state, cursor: Math.max(0, Math.min(charsOf(state.input).length, cursor)) }
}

/** Clear the input and reset history browsing without touching attachments. */
export function clearText(state: TuiState): TuiState {
  return { ...state, input: '', cursor: 0, historyIndex: -1, draft: '' }
}

/** Clear the current input, attachments, and history browsing. */
export function clearInput(state: TuiState): TuiState {
  return { ...clearText(state), attachments: [] }
}

/** Replace the input, used by history navigation and tests. */
export function setInput(state: TuiState, input: string): TuiState {
  return { ...state, input, cursor: charsOf(input).length }
}

/** Browse to the previous history entry, preserving the draft. */
export function historyPrev(state: TuiState): TuiState {
  if (state.history.length === 0) return state
  if (state.historyIndex === -1) {
    const index = state.history.length - 1
    return { ...state, historyIndex: index, draft: state.input, input: state.history[index]!, cursor: charsOf(state.history[index]!).length }
  }
  if (state.historyIndex === 0) return state
  const index = state.historyIndex - 1
  return { ...state, historyIndex: index, input: state.history[index]!, cursor: charsOf(state.history[index]!).length }
}

/** Browse to the next history entry, restoring the draft at the end. */
export function historyNext(state: TuiState): TuiState {
  if (state.historyIndex === -1) return state
  const index = state.historyIndex + 1
  if (index >= state.history.length) {
    return { ...state, historyIndex: -1, input: state.draft, cursor: charsOf(state.draft).length }
  }
  return { ...state, historyIndex: index, input: state.history[index]!, cursor: charsOf(state.history[index]!).length }
}

/** Adjust the transcript scroll offset. */
export function scrollBy(state: TuiState, delta: number): TuiState {
  return { ...state, scroll: Math.max(0, state.scroll + delta) }
}

/** Set the bounce phase used by the renderer. */
export function setBounce(state: TuiState, bounce: number): TuiState {
  return { ...state, bounce }
}

/** Join text blocks and image placeholders, ignoring reasoning and tool calls. */
function textOf(content: readonly ContentBlock[]): string {
  let text = ''
  for (const block of content) {
    if (block.type === 'text') {
      text += block.text
    } else if (block.type === 'image') {
      text += `${text.length > 0 ? ' ' : ''}[图片: ${block.name ?? block.mediaType}]`
    }
  }
  return text
}

/** Compact one tool call argument record for the card header. */
function formatArgs(args: Readonly<Record<string, unknown>>): string {
  return Object.entries(args)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' ')
}

/** Keep the first few lines and a character cap for a tool result. */
function firstLines(text: string, lines: number, maxChars: number): string {
  return text.split('\n').slice(0, lines).join('\n').slice(0, maxChars)
}

/** Find a tool entry by provider call id, searching newest first. */
function findTool(entries: readonly TuiEntry[], callId: string): number {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!
    if (entry.kind === 'tool' && entry.callId === callId) return index
  }
  return -1
}

/** Append one entry while keeping the transcript bounded. */
function pushEntry(state: TuiState, entry: TuiEntry): TuiState {
  const entries = [...state.entries, entry]
  return { ...state, entries: entries.length > MAX_ENTRIES ? entries.slice(-MAX_ENTRIES) : entries }
}

/** Split into code points so cursor arithmetic matches user-visible characters. */
function charsOf(text: string): string[] {
  return Array.from(text)
}

/** Turn an unknown failure into one line. */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
