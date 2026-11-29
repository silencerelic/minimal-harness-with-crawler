/**
 * Live agent vocabulary. An `Agent` is a handle over one session; creation
 * and driving belong to the agent-loop plugin.
 * @module @agent-crawler/agent/types
 */

import type { SessionId } from '../session/index.ts'

/** A live agent handle. */
export interface Agent {
  /** Process-local agent identity. */
  readonly id: string
  /** Durable session this agent drives. */
  readonly sessionId: SessionId
}

/** Options for creating one agent. */
export interface CreateAgentOptions {
  /** Live session identity shared by the registry and the log. */
  readonly sessionId: SessionId
}

/**
 * Builds the concrete agent handle. The agent-loop plugin installs it on the
 * registry; the registry owns publication and duplicate detection.
 */
export type AgentFactory = (options: CreateAgentOptions) => Agent
