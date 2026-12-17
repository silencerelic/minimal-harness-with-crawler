/**
 * UI-agnostic conversation controller. It owns the session, agent, active turn,
 * cancellation, and `/clear` reset so the line REPL and the full-screen TUI
 * share one implementation.
 * @module @agent-crawler/app/conversation
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '../core/agent/index.ts'
import { HarnessError } from '../core/error/index.ts'
import { createUserMessage } from '../core/llm/index.ts'
import type { ContentBlock, ImageBlock, ModelRoute } from '../core/llm/index.ts'
import type { SessionEvent, SessionEventInput, SessionId } from '../core/session/index.ts'

/** Lifecycle of the single conversation turn. */
export type ConversationStatus = 'idle' | 'busy' | 'cancelling'

/** Observable controller state. */
export interface ConversationSnapshot {
  readonly sessionId: SessionId
  readonly status: ConversationStatus
  readonly route: ModelRoute
}

/** Result of one submitted message. */
export type TurnOutcome =
  | { readonly status: 'completed' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly error: unknown }

/** Callbacks for committed session events and controller state changes. */
export interface ConversationListener {
  /** Called for every event committed to the current session. */
  readonly event?: (event: SessionEvent) => void
  /** Called whenever the controller status or session identity changes. */
  readonly state?: (snapshot: ConversationSnapshot) => void
}

/** Owns one session, one agent, and at most one active turn. */
export class ConversationController {
  private readonly listeners = new Set<ConversationListener>()
  private readonly offSession: () => boolean
  private active: AbortController | undefined
  private status: ConversationStatus = 'idle'

  private constructor(
    private readonly ctx: Context,
    readonly route: ModelRoute,
    private sessionId: SessionId,
    private agent: Agent,
  ) {
    this.offSession = ctx.on('session/event', (session: SessionId, event) => {
      if (session !== this.sessionId) return
      for (const listener of this.listeners) listener.event?.(event)
    })
  }

  /**
   * Validate the services, create the first session and agent, and return a
   * controller ready for input.
   * @param ctx - mounted context providing the agent services.
   * @param cwd - working directory recorded on each new session.
   * @returns the controller.
   */
  static async create(ctx: Context, cwd: string = process.cwd()): Promise<ConversationController> {
    if (ctx.llm === undefined || ctx.sessions === undefined
      || ctx.agents === undefined || ctx.agentLoop === undefined) {
      throw new HarnessError(
        'The conversation UI needs ctx.llm, ctx.sessions, ctx.agents, and ctx.agentLoop; use an agent profile',
        'CLI_MISSING_SERVICE',
      )
    }
    const route = ctx.llm.resolveRoute()
    const sessionId = ctx.sessions.create({ cwd })
    const agent = await ctx.agents.create({ sessionId })
    return new ConversationController(ctx, route, sessionId, agent)
  }

  /** Current session and turn status. */
  get snapshot(): ConversationSnapshot {
    return { sessionId: this.sessionId, status: this.status, route: this.route }
  }

  /**
   * Subscribe to committed events and controller state.
   * @param listener - callbacks to install.
   * @returns the disposer that removes them.
   */
  subscribe(listener: ConversationListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Append one user message and drive a turn.
   * @param text - user input; may be empty when images are attached.
   * @param images - attached images, recorded after the text block.
   * @returns how the turn ended.
   */
  async send(text: string, images: readonly ImageBlock[] = []): Promise<TurnOutcome> {
    const value = text.trim()
    if (value.length === 0 && images.length === 0) {
      throw new HarnessError('Message or image must be non-empty', 'CONVERSATION_EMPTY_INPUT')
    }
    if (this.status !== 'idle') {
      throw new HarnessError('A turn is already running', 'CONVERSATION_BUSY')
    }

    const content: ContentBlock[] = [
      ...(value.length > 0 ? [{ type: 'text' as const, text: value }] : []),
      ...images,
    ]
    this.ctx.sessions.append(this.sessionId, {
      type: 'user/message',
      message: createUserMessage({ content }),
    })

    const controller = new AbortController()
    this.active = controller
    this.setStatus('busy')
    try {
      await this.ctx.agentLoop.runTurn(this.agent, { signal: controller.signal })
      return { status: 'completed' }
    } catch (error) {
      if (controller.signal.aborted
        || (error instanceof HarnessError && error.code === 'TURN_ABORTED')) {
        return { status: 'cancelled' }
      }
      return { status: 'failed', error }
    } finally {
      if (this.active === controller) this.active = undefined
      this.setStatus('idle')
    }
  }

  /**
   * Cancel the active turn without closing the conversation.
   * @returns true when a running turn was asked to stop.
   */
  cancel(): boolean {
    if (this.active === undefined || this.active.signal.aborted) return false
    this.setStatus('cancelling')
    this.active.abort()
    return true
  }

  /**
   * Start a fresh session and agent. Only valid between turns.
   * @returns the new session identity.
   */
  async clear(): Promise<SessionId> {
    if (this.status !== 'idle') {
      throw new HarnessError('Cannot clear the conversation while a turn is running', 'CONVERSATION_BUSY')
    }
    const sessionId = this.ctx.sessions.create({ cwd: this.sessionCwd() })
    const agent = await this.ctx.agents.create({ sessionId })
    this.sessionId = sessionId
    this.agent = agent
    this.emitState()
    return sessionId
  }

  /**
   * Replace the current conversation with a stored one. Events are replayed
   * into a fresh session so the model history and the UI stay consistent;
   * callers that persist events must suspend their writer around this call.
   * @param events - validated events from a history file.
   * @returns the new session identity.
   */
  async restore(events: readonly SessionEvent[]): Promise<SessionId> {
    if (this.status !== 'idle') {
      throw new HarnessError('Cannot open history while a turn is running', 'CONVERSATION_BUSY')
    }
    const sessionId = this.ctx.sessions.create({ cwd: this.sessionCwd() })
    const agent = await this.ctx.agents.create({ sessionId })
    this.sessionId = sessionId
    this.agent = agent
    this.emitState()
    for (const event of events) {
      this.ctx.sessions.append(sessionId, toEventInput(event))
    }
    this.emitState()
    return sessionId
  }

  /** Abort any active turn and remove subscriptions. */
  dispose(): void {
    this.active?.abort()
    this.offSession()
    this.listeners.clear()
  }

  private setStatus(status: ConversationStatus): void {
    if (this.status === status) return
    this.status = status
    this.emitState()
  }

  private emitState(): void {
    const snapshot = this.snapshot
    for (const listener of this.listeners) listener.state?.(snapshot)
  }

  private sessionCwd(): string {
    return this.ctx.sessions.meta(this.sessionId).cwd ?? process.cwd()
  }
}

/** Strip the store-owned sequence number before replaying one event. */
function toEventInput(event: SessionEvent): SessionEventInput {
  switch (event.type) {
    case 'turn/start':
    case 'turn/end': {
      return { type: event.type, turnId: event.turnId }
    }
    case 'user/message': {
      return { type: 'user/message', message: event.message }
    }
    case 'assistant/message': {
      return { type: 'assistant/message', message: event.message }
    }
    case 'tool/result': {
      return { type: 'tool/result', message: event.message }
    }
    case 'tool/call': {
      return { type: event.type, callId: event.callId, name: event.name, args: event.args }
    }
    default: {
      const never: never = event
      return never
    }
  }
}
