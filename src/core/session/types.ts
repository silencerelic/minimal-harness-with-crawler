/**
 * Durable session vocabulary. Every event below is appended to the log and is
 * sufficient to reconstruct the model request history.
 * @module @agent-crawler/session/types
 */

import type { AssistantMessage, ToolResultMessage, UserMessage } from '../llm/index.ts'

/** Opaque session identity. */
export type SessionId = string & { readonly __brand: 'SessionId' }

/** Session creation metadata. */
export interface SessionMeta {
  /** Absolute working directory used for tool execution. */
  readonly cwd?: string
}

/** Distributes `Omit` over a union so discriminated members stay correlated. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** One durable session event, discriminated by `type`. */
export type SessionEvent =
  | { readonly type: 'turn/start'; readonly seq: number; readonly turnId: string }
  | { readonly type: 'user/message'; readonly seq: number; readonly message: UserMessage }
  | { readonly type: 'assistant/message'; readonly seq: number; readonly message: AssistantMessage }
  | {
    readonly type: 'tool/call'
    readonly seq: number
    readonly callId: string
    readonly name: string
    readonly args: Readonly<Record<string, unknown>>
  }
  | {
    readonly type: 'tool/result'
    readonly seq: number
    readonly message: ToolResultMessage
  }
  | { readonly type: 'turn/end'; readonly seq: number; readonly turnId: string }

/**
 * An event before the store assigns its sequence number. Callers supply the
 * payload; `seq` belongs to `ctx.sessions`.
 */
export type SessionEventInput = DistributiveOmit<SessionEvent, 'seq'>
