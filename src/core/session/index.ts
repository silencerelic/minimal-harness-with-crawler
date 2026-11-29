/**
 * Service Definition for the session log (`ctx.sessions`). The log is
 * append-only; `deriveMessages()` is the only projection the agent loop reads.
 * @module @agent-crawler/session
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { HarnessError } from '../error/index.ts'
import type { Message } from '../llm/index.ts'
import type { SessionEvent, SessionEventInput, SessionId, SessionMeta } from './types.ts'

export type { SessionEvent, SessionEventInput, SessionId, SessionMeta } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionStore
  }

  interface Events {
    /**
     * Broadcast one committed session event to live observers.
     * @param session - the session that owns the event.
     * @param event - the committed event.
     * @mode emit
     */
    'session/event'(session: SessionId, event: SessionEvent): void
  }
}

/** One in-memory session log. */
interface SessionRecord {
  readonly meta: SessionMeta
  readonly events: SessionEvent[]
}

/** Append-only session store, registered as `ctx.sessions`. */
export class SessionStore extends Service {
  private readonly records = new Map<SessionId, SessionRecord>()

  /**
   * @param ctx - the owning plugin context.
   */
  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }

  /**
   * Create an empty session.
   * @param meta - creation metadata such as the working directory.
   * @returns the new session identity.
   */
  create(meta?: SessionMeta): SessionId {
    const session = randomUUID() as SessionId
    this.records.set(session, {
      meta: meta ?? {},
      events: [],
    })
    return session
  }

  /**
   * Append one event, assigning its sequence number.
   * @param session - target session.
   * @param input - event payload; `seq` is owned by the store.
   * @returns the committed event, with its assigned sequence number.
   */
  append(session: SessionId, input: SessionEventInput): SessionEvent {
    const record = this.require(session)
    const event = { ...input, seq: record.events.length } as SessionEvent
    record.events.push(event)
    this.ctx.emit('session/event', session, event)
    return event
  }

  /**
   * Read the metadata recorded at creation.
   * @param session - target session.
   * @returns the session metadata.
   */
  meta(session: SessionId): SessionMeta {
    return this.require(session).meta
  }

  /**
   * Read the committed event log in sequence order.
   * @param session - target session.
   * @returns the session's events.
   */
  events(session: SessionId): readonly SessionEvent[] {
    return [...this.require(session).events]
  }

  /**
   * Project the committed log into model history.
   *
   * `tool/call` is recorded for replay and presentation; the model-visible
   * call already lives inside the preceding `assistant/message` blocks, so it
   * contributes no extra message.
   * @param session - target session.
   * @returns the messages the model would see for this session.
   */
  deriveMessages(session: SessionId): readonly Message[] {
    const messages: Message[] = []
    for (const event of this.require(session).events) {
      switch (event.type) {
        case 'user/message': {
          messages.push(event.message)
          break
        }
        case 'assistant/message': {
          if (event.message.content.length > 0) {
            messages.push(event.message)
          }
          break
        }
        case 'tool/result': {
          messages.push(event.message)
          break
        }
        case 'tool/call':
        case 'turn/start':
        case 'turn/end': {
          break
        }
        default: {
          const never: never = event
          throw new HarnessError(`Unknown session event: ${JSON.stringify(never)}`, 'SESSION_UNKNOWN_EVENT')
        }
      }
    }
    return messages
  }

  private require(session: SessionId): SessionRecord {
    const record = this.records.get(session)
    if (!record) {
      throw new HarnessError(`Session ${session} does not exist`, 'SESSION_NOT_FOUND')
    }
    return record
  }
}

export default SessionStore
