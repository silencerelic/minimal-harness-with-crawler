/**
 * Chat history persistence for the launcher. Each conversation is one JSONL
 * file under `data/acd爬取对话历史`: a header line followed by committed
 * session events. The files are append-only while a conversation continues.
 * @module @agent-crawler/app/history
 */

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { HarnessError } from '../core/error/index.ts'
import type {
  AssistantMessage,
  ContentBlock,
  Message,
  MessageId,
  ModelMessageSource,
  ToolCallId,
  ToolMessageSource,
  ToolResultMessage,
  UserMessage,
  UserMessageSource,
} from '../core/llm/index.ts'
import type { SessionEvent } from '../core/session/index.ts'
import { isRecord } from '../core/util/guards.ts'

/** Directory name used under the process working directory. */
export const HISTORY_DIRECTORY_NAME = 'acd爬取对话历史'

/** Default history directory. */
export function defaultHistoryDirectory(): string {
  return resolve(process.cwd(), 'data', HISTORY_DIRECTORY_NAME)
}

/** One file in the history directory, summarized for selection. */
export interface HistorySummary {
  readonly path: string
  readonly sessionId: string
  readonly title: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly messages: number
}

/** One loaded conversation, including its replayable events. */
export interface HistoryRecord extends HistorySummary {
  readonly events: readonly SessionEvent[]
}

interface HistoryHeader {
  readonly type: 'acd/history'
  readonly version: 1
  readonly sessionId: string
  readonly createdAt: string
}

/** Append-only history writer and reader. */
export class HistoryStore {
  private sessionId: string | undefined
  private file: string | undefined
  private suspended = false
  private queue: Promise<void> = Promise.resolve()
  /** Called when an asynchronous append fails. */
  onError: ((error: unknown) => void) | undefined

  /**
   * @param directory - history directory; defaults to `data/acd爬取对话历史`.
   */
  constructor(readonly directory: string = defaultHistoryDirectory()) {}

  /** Bind subsequent appends to one in-memory session. */
  useSession(sessionId: string, file?: string): void {
    this.sessionId = sessionId
    this.file = file
  }

  /** Stop writing while events are replayed from a loaded file. */
  suspend(): void {
    this.suspended = true
  }

  /** Resume writing after a replay. */
  resume(): void {
    this.suspended = false
  }

  /**
   * Queue one committed event after the previous write.
   * @param event - event to append.
   */
  append(event: SessionEvent): void {
    if (this.suspended) return
    const sessionId = this.sessionId
    if (sessionId === undefined) return
    this.queue = this.queue.then(async () => {
      const file = await this.ensureFileFor(sessionId, this.sessionId === sessionId ? this.file : undefined)
      await appendFile(file, `${JSON.stringify(event)}\n`, 'utf8')
      if (this.sessionId === sessionId && this.file === undefined) this.file = file
    }).catch((error: unknown) => {
      this.onError?.(error)
    })
  }

  /** Wait for queued writes to reach disk. */
  async flush(): Promise<void> {
    await this.queue
  }

  /** List non-empty conversations, newest first. */
  async list(): Promise<HistorySummary[]> {
    let names: string[]
    try {
      names = await readdir(this.directory)
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
    const records: HistoryRecord[] = []
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      try {
        const record = await this.read(join(this.directory, name))
        if (record.messages > 0) records.push(record)
      } catch {
        // A partially written or hand-edited file must not hide the others.
      }
    }
    return records
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(({ events: _events, ...summary }) => summary)
  }

  /** Load one history file and validate every event. */
  async read(file: string): Promise<HistoryRecord> {
    const text = await readFile(file, 'utf8')
    const lines = text.split('\n').filter((line) => line.trim().length > 0)
    if (lines.length === 0) throw invalid(file, 1, 'empty history file')
    const header = parseHeader(lines[0]!, file)
    const events: SessionEvent[] = []
    for (let index = 1; index < lines.length; index++) {
      events.push(parseEvent(lines[index]!, file, index + 1))
    }
    const info = await stat(file)
    const title = titleOf(events) ?? basename(file, '.jsonl')
    return {
      path: file,
      sessionId: header.sessionId,
      title,
      createdAt: header.createdAt,
      updatedAt: info.mtime.toISOString(),
      messages: events.filter((event) => event.type === 'user/message' || event.type === 'assistant/message').length,
      events,
    }
  }

  private async ensureFileFor(sessionId: string, file: string | undefined): Promise<string> {
    if (file !== undefined) return file
    await mkdir(this.directory, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(this.directory, `${stamp}-${sessionId.slice(0, 8)}-${randomUUID().slice(0, 4)}.jsonl`)
    const header: HistoryHeader = {
      type: 'acd/history',
      version: 1,
      sessionId,
      createdAt: new Date().toISOString(),
    }
    await writeFile(path, `${JSON.stringify(header)}\n`, { encoding: 'utf8', flag: 'wx' })
    return path
  }
}

/** Validate one header line. */
function parseHeader(line: string, file: string): HistoryHeader {
  const value = parseJson(line, file, 1)
  if (!isRecord(value) || value.type !== 'acd/history' || value.version !== 1
    || typeof value.sessionId !== 'string' || typeof value.createdAt !== 'string') {
    throw invalid(file, 1, 'invalid history header')
  }
  return {
    type: 'acd/history',
    version: 1,
    sessionId: value.sessionId,
    createdAt: value.createdAt,
  }
}

/** Validate one stored session event. */
function parseEvent(line: string, file: string, lineNumber: number): SessionEvent {
  const value = parseJson(line, file, lineNumber)
  if (!isRecord(value) || typeof value.type !== 'string' || typeof value.seq !== 'number') {
    throw invalid(file, lineNumber, 'invalid event')
  }
  switch (value.type) {
    case 'turn/start':
    case 'turn/end': {
      return { type: value.type, seq: value.seq, turnId: text(value.turnId, file, lineNumber) }
    }
    case 'user/message': {
      return { type: value.type, seq: value.seq, message: parseMessage(value.message, 'user', file, lineNumber) }
    }
    case 'assistant/message': {
      return { type: value.type, seq: value.seq, message: parseMessage(value.message, 'assistant', file, lineNumber) }
    }
    case 'tool/result': {
      return { type: value.type, seq: value.seq, message: parseMessage(value.message, 'tool', file, lineNumber) }
    }
    case 'tool/call': {
      return {
        type: value.type,
        seq: value.seq,
        callId: text(value.callId, file, lineNumber),
        name: text(value.name, file, lineNumber),
        args: record(value.args, file, lineNumber),
      }
    }
    default: {
      throw invalid(file, lineNumber, `unknown event type "${value.type}"`)
    }
  }
}

/** Validate one user message. */
function parseMessage(value: unknown, role: 'user', file: string, lineNumber: number): UserMessage
/** Validate one assistant message. */
function parseMessage(value: unknown, role: 'assistant', file: string, lineNumber: number): AssistantMessage
/** Validate one tool result message. */
function parseMessage(value: unknown, role: 'tool', file: string, lineNumber: number): ToolResultMessage
/** Validate one user/assistant/tool message. */
function parseMessage(value: unknown, role: Message['role'], file: string, lineNumber: number): Message {
  if (!isRecord(value) || value.role !== role) {
    throw invalid(file, lineNumber, `invalid ${role} message`)
  }
  const id = text(value.id, file, lineNumber) as MessageId
  const content = parseBlocks(value.content, role, file, lineNumber)
  const source = parseSource(value.source, role, file, lineNumber)
  if (role === 'tool') {
    return {
      id,
      role: 'tool',
      content,
      source: source as ToolMessageSource,
      toolCallId: text(value.toolCallId, file, lineNumber) as ToolCallId,
      ...(value.isError === true ? { isError: true } : {}),
    }
  }
  if (role === 'assistant') {
    return { id, role: 'assistant', content, source: source as ModelMessageSource }
  }
  return { id, role: 'user', content, source: source as UserMessageSource }
}

/** Validate content blocks for one message role. */
function parseBlocks(value: unknown, role: Message['role'], file: string, lineNumber: number): ContentBlock[] {
  if (!Array.isArray(value)) throw invalid(file, lineNumber, 'message content must be a list')
  return value.map((raw): ContentBlock => {
    if (!isRecord(raw) || typeof raw.type !== 'string') throw invalid(file, lineNumber, 'invalid content block')
    if (raw.type === 'text') {
      return { type: 'text', text: text(raw.text, file, lineNumber) }
    }
    if (raw.type === 'reasoning') {
      if (role !== 'assistant') throw invalid(file, lineNumber, 'reasoning is assistant-only')
      return { type: 'reasoning', text: text(raw.text, file, lineNumber) }
    }
    if (raw.type === 'tool-call') {
      if (role !== 'assistant') throw invalid(file, lineNumber, 'tool calls are assistant-only')
      return {
        type: 'tool-call',
        id: text(raw.id, file, lineNumber) as ToolCallId,
        name: text(raw.name, file, lineNumber),
        arguments: text(raw.arguments, file, lineNumber),
      }
    }
    if (raw.type === 'image') {
      if (role === 'assistant') throw invalid(file, lineNumber, 'images require a user or tool message')
      const mediaType = text(raw.mediaType, file, lineNumber)
      const data = text(raw.data, file, lineNumber)
      if (!mediaType.startsWith('image/')) {
        throw invalid(file, lineNumber, 'image mediaType must be an image/* MIME type')
      }
      if (data.length === 0) throw invalid(file, lineNumber, 'image data must be non-empty base64')
      return {
        type: 'image',
        mediaType,
        data,
        ...(typeof raw.name === 'string' && raw.name.length > 0 ? { name: raw.name } : {}),
      }
    }
    throw invalid(file, lineNumber, `unknown content block "${raw.type}"`)
  })
}

/** Validate the producer source attached to a message. */
function parseSource(value: unknown, role: Message['role'], file: string, lineNumber: number): Message['source'] {
  if (!isRecord(value)) throw invalid(file, lineNumber, 'message source must be a record')
  if (role === 'user') {
    if (value.kind !== 'user') throw invalid(file, lineNumber, 'user message source must be user')
    return { kind: 'user' }
  }
  if (role === 'assistant') {
    if (value.kind !== 'model') throw invalid(file, lineNumber, 'assistant message source must be model')
    return {
      kind: 'model',
      provider: text(value.provider, file, lineNumber),
      model: text(value.model, file, lineNumber),
    }
  }
  if (value.kind !== 'tool') throw invalid(file, lineNumber, 'tool message source must be tool')
  return { kind: 'tool', callId: text(value.callId, file, lineNumber) as ToolCallId }
}

/** Parse one JSON line with a stable error code. */
function parseJson(line: string, file: string, lineNumber: number): unknown {
  try {
    return JSON.parse(line)
  } catch (error) {
    throw invalid(file, lineNumber, 'malformed JSON', error)
  }
}

/** Require a string field. */
function text(value: unknown, file: string, lineNumber: number): string {
  if (typeof value !== 'string') throw invalid(file, lineNumber, 'expected a string')
  return value
}

/** Require a record field. */
function record(value: unknown, file: string, lineNumber: number): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(file, lineNumber, 'expected a record')
  return value
}

/** First user message text, truncated for the picker. */
function titleOf(events: readonly SessionEvent[]): string | undefined {
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const text = event.message.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (text.length > 0) return text.length <= 60 ? text : `${text.slice(0, 59)}…`
    const images = event.message.content.filter((block) => block.type === 'image').length
    if (images > 0) return images === 1 ? '[图片]' : `[图片 ×${images}]`
  }
  return undefined
}

/** Stable invalid-history failure. */
function invalid(file: string, line: number, message: string, cause?: unknown): HarnessError {
  return new HarnessError(
    `Invalid history file ${basename(file)} line ${line}: ${message}`,
    'HISTORY_INVALID_FILE',
    cause === undefined ? undefined : { cause },
  )
}

/** Missing directory is an empty history list. */
function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}
