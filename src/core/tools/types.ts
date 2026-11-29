/**
 * Tool definition and invocation vocabulary shared by the registry and the
 * execution pipeline.
 * @module @agent-crawler/tools/types
 */

import type { Agent } from '../agent/index.ts'
import type { TextBlock, ToolSchema } from '../llm/index.ts'

/** Identity and cancellation available to one tool execution. */
export interface ToolRunContext {
  /** Provider-issued call id, stable across retries and replay. */
  readonly toolCallId: string
  /** Cancellation of the owning step. */
  readonly signal: AbortSignal
  /** The agent that requested the call. */
  readonly agent: Agent
}

/** Normalized tool outcome delivered to the model and the log. */
export interface ToolResult {
  /** Model-facing text blocks; tools return text until attachments land. */
  readonly content: readonly TextBlock[]
  /** Whether the call failed; failures are results, not thrown errors. */
  readonly isError: boolean
}

/** One model-requested call. */
export interface ToolCall {
  /** Provider-issued call id. */
  readonly id: string
  /** Registered tool name. */
  readonly name: string
  /** Validated arguments. */
  readonly args: Readonly<Record<string, unknown>>
}

/** Options for one execution batch. */
export interface ExecuteOptions {
  /** Agent whose scope admits the tools. */
  readonly agent: Agent
  /** Cancellation of the whole batch. */
  readonly signal?: AbortSignal
  /** Upper bound on concurrent calls in the batch. */
  readonly maxConcurrency?: number
}

/** A registered tool: its model-facing schema plus the execution body. */
export interface ToolDefinition extends ToolSchema {
  /**
   * Run one accepted call and return its canonical value.
   * @param args - frozen, schema-validated model arguments.
   * @param exec - execution identity, cancellation, and owning agent.
   * @returns the canonical result value.
   */
  execute(args: Readonly<Record<string, unknown>>, exec: ToolRunContext): Promise<unknown>
}

/**
 * Type-check a tool definition without changing it. The identity body keeps
 * definitions declarative; registry behavior lives in `ctx.tools`.
 * @param definition - the tool definition to check.
 * @returns the same definition.
 */
export function defineTool(definition: ToolDefinition): ToolDefinition {
  return definition
}
