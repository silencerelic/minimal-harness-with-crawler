/**
 * Message builders. Identity is assigned once, where the message enters the
 * durable log, so later projections preserve the same `MessageId`.
 * @module @agent-crawler/llm/message
 */

import { randomUUID } from 'node:crypto'
import type {
  AssistantMessage,
  ContentBlock,
  ToolResultMessage,
  UserMessage,
} from './types.ts'

/** Attach a fresh stable identity to one message. */
function identify<T extends object>(message: T): T & { readonly id: string } {
  return Object.freeze({ ...message, id: randomUUID() })
}

/**
 * Create one user-role message.
 * @param input - model-facing content.
 * @returns an identified user message.
 */
export function createUserMessage(input: {
  readonly content: readonly ContentBlock[]
}): UserMessage {
  return identify({
    role: 'user' as const,
    content: input.content,
    source: { kind: 'user' as const },
  })
}

/**
 * Create one model-produced assistant message.
 * @param input - content plus the provider/model route that produced it.
 * @returns an identified assistant message.
 */
export function createAssistantMessage(input: {
  readonly content: readonly ContentBlock[]
  readonly provider: string
  readonly model: string
}): AssistantMessage {
  return identify({
    role: 'assistant' as const,
    content: input.content,
    source: {
      kind: 'model' as const,
      provider: input.provider,
      model: input.model,
    },
  })
}

/**
 * Create one tool-role message answering a model tool call.
 * @param input - call identity, result blocks, and outcome.
 * @returns an identified tool message.
 */
export function createToolResultMessage(input: {
  readonly callId: string
  readonly content: readonly ContentBlock[]
  readonly isError: boolean
}): ToolResultMessage {
  return identify({
    role: 'tool' as const,
    content: input.content,
    source: { kind: 'tool' as const, callId: input.callId },
    toolCallId: input.callId,
    isError: input.isError,
  })
}
