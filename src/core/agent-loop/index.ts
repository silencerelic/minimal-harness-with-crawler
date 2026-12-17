/**
 * Concrete agent-loop plugin: creates agents, publishes them through the
 * registry, and drives turns until no step is owed.
 * @module @agent-crawler/agent-loop
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../error/index.ts'
import type { Agent, CreateAgentOptions } from '../agent/index.ts'
import {
  BlockAssembler,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '../llm/index.ts'
import type { FinishReason, TextBlock, ToolCallBlock } from '../llm/index.ts'
import type { SessionId } from '../session/index.ts'
import type { ToolCall, ToolResult } from '../tools/index.ts'
import type {} from '../system-prompt/index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentLoop: AgentLoop
  }
}

/** Plugin config. */
export interface Config {
  /** Maximum model requests in one turn before the loop stops. */
  maxSteps?: number
}

/** One tool call as emitted by the model, before argument parsing. */
interface RequestedCall {
  readonly id: string
  readonly name: string
  readonly arguments: string
}

/** One streamed model step. */
interface StepOutput {
  readonly text: string
  readonly calls: readonly RequestedCall[]
  readonly finish: FinishReason
}

/** Options for one turn. */
export interface RunTurnOptions {
  /** Cancels the turn before or during any model or tool step. */
  readonly signal?: AbortSignal
  /** Ends tool use and reserves one model request to answer from existing evidence. */
  readonly finalizeSignal?: AbortSignal
  /** Absolute research deadline exposed to tools that report time remaining. */
  readonly researchDeadline?: number
  /** Lets an in-flight model step finish after tool use ends. Defaults to finalizeSignal. */
  readonly finalizeModelSignal?: AbortSignal
}

/**
 * Turn/step driver, registered as `ctx.agentLoop`. It installs the Agent
 * factory on `ctx.agents` and drives turns for agents that registry still
 * reports as live.
 */
export class AgentLoop extends Service {
  static inject = ['agents', 'sessions', 'llm', 'tools', 'systemPrompt']

  static Config: z<Config> = z.object({
    maxSteps: z.number().default(16),
  })

  private readonly maxSteps: number

  /**
   * @param ctx - the owning plugin context.
   * @param config - resolved plugin config.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'agentLoop')
    this.maxSteps = config.maxSteps ?? 16
    this.ctx.effect(() => this.ctx.agents.setFactory((options) => this.createAgent(options)))
  }

  /**
   * Drive one turn for a live agent: claim input, stream steps, dispatch tools,
   * and commit durable events until the turn closes.
   *
   * Cancellation is cooperative. An aborted signal stops before the next model
   * request and is forwarded to the stream and tool batch. If the assistant
   * already committed tool calls, the batch still records one result per call
   * before `TURN_ABORTED` is thrown, so the session stays a valid model history.
   * @param agent - the agent to drive.
   * @param options - cancellation for the turn.
   */
  async runTurn(agent: Agent, options: RunTurnOptions = {}): Promise<void> {
    if (this.ctx.agents.get(agent.id) !== agent) {
      throw new HarnessError(`Agent ${agent.id} is not live in this registry`, 'AGENT_NOT_LIVE')
    }

    const { signal, finalizeSignal, finalizeModelSignal = finalizeSignal } = options
    const researchSignal = signal === undefined ? finalizeSignal
      : finalizeSignal === undefined ? signal : AbortSignal.any([signal, finalizeSignal])
    const modelSignal = signal === undefined ? finalizeModelSignal
      : finalizeModelSignal === undefined ? signal : AbortSignal.any([signal, finalizeModelSignal])
    throwIfTurnAborted(signal)
    const session = agent.sessionId
    const input = this.ctx.sessions.events(session).findLast(event => event.type === 'user/message')
    const question = input?.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
    const turnId = randomUUID()
    let completed = false

    this.ctx.sessions.append(session, { type: 'turn/start', turnId })

    try {
      for (let step = 0; step < this.maxSteps; step++) {
        if (finalizeSignal !== undefined && (finalizeSignal.aborted || step === this.maxSteps - 1)) {
          await this.finalize(session, question, signal)
          completed = true
          break
        }
        let output: StepOutput
        try {
          output = await this.streamStep(session, question, modelSignal)
        } catch (error) {
          if (signal?.aborted === true) throw turnAborted(error)
          if (finalizeSignal?.aborted === true) continue
          throw error
        }
        if (output.finish.kind === 'error' || output.finish.kind === 'aborted') {
          if (signal?.aborted === true) throw turnAborted(output.finish.failure)
          throw new HarnessError(
            `The model stream failed during turn ${turnId}: ${output.finish.failure.message}`,
            'LLM_STREAM_ERROR',
          )
        }
        if (output.calls.length === 0) {
          completed = true
          break
        }
        // Always close an already-committed tool batch, even when cancellation
        // raced the stream, so every tool call has a matching result.
        try {
          await this.dispatchTools(agent, session, question, output.calls, researchSignal, options.researchDeadline)
        } catch (error) {
          if (signal?.aborted === true) throw turnAborted(error)
          throw error
        }
        throwIfTurnAborted(signal)
      }
      if (!completed) {
        throw new HarnessError(`Turn exceeded the ${this.maxSteps}-step limit`, 'TURN_STEP_LIMIT')
      }
    } finally {
      this.ctx.sessions.append(session, { type: 'turn/end', turnId })
    }
  }

  private createAgent(options: CreateAgentOptions): Agent {
    return { id: randomUUID(), sessionId: options.sessionId }
  }

  private async finalize(session: SessionId, question: string, signal: AbortSignal | undefined): Promise<void> {
    throwIfTurnAborted(signal)
    this.ctx.sessions.append(session, {
      type: 'user/message',
      message: createUserMessage({ content: [{
        type: 'text',
        text: 'Research time has ended. Answer the original request from the evidence collected, in the requested format. Include citations only if the format permits them.',
      }] }),
    })
    const output = await this.streamStep(session, question, signal, true)
    if (output.finish.kind !== 'stop' || output.calls.length > 0 || !output.text.trim()) {
      throw new HarnessError('The model did not complete a textual answer in the final step', 'TURN_FINALIZATION_FAILED')
    }
  }

  /** Run one model step and commit its assistant message. */
  private async streamStep(session: SessionId, question: string, signal?: AbortSignal, final = false): Promise<StepOutput> {
    throwIfTurnAborted(signal)
    const meta = this.ctx.sessions.meta(session)
    const system = this.ctx.systemPrompt.assemble({ ...meta, question, sessionId: session })
    const messages = this.ctx.sessions.deriveMessages(session)
    const tools = final ? [] : this.ctx.tools.schemas()

    const route = this.ctx.llm.resolveRoute()
    const assembler = new BlockAssembler()
    const stream = this.ctx.llm.stream({ system, messages, tools, phase: final ? 'final' : 'research' }, signal)
    for await (const chunk of stream) assembler.push(chunk)
    throwIfTurnAborted(signal)

    const content = assembler.blocks()
    const text = content
      .filter((block): block is TextBlock => block.type === 'text')
      .map(block => block.text)
      .join('')
    const calls = content
      .filter((block): block is ToolCallBlock => block.type === 'tool-call')
      .map((block): RequestedCall => ({
        id: block.id,
        name: block.name,
        arguments: block.arguments,
      }))

    this.ctx.sessions.append(session, {
      type: 'assistant/message',
      message: createAssistantMessage({
        content,
        provider: route.provider,
        model: route.model,
      }),
    })

    return { text, calls, finish: assembler.finish }
  }

  /** Execute one batch of model calls and commit every result in order. */
  private async dispatchTools(
    agent: Agent,
    session: SessionId,
    question: string,
    calls: readonly RequestedCall[],
    signal?: AbortSignal,
    researchDeadline?: number,
  ): Promise<void> {
    const results: Array<ToolResult | undefined> = new Array(calls.length)
    const batch: ToolCall[] = []
    const batchIndexes: number[] = []

    calls.forEach((call, index) => {
      const args = parseToolArguments(call.arguments)
      if (args === undefined) {
        this.ctx.sessions.append(session, {
          type: 'tool/call',
          callId: call.id,
          name: call.name,
          args: {},
        })
        results[index] = toolError(`Tool call ${call.name} returned invalid JSON arguments`)
        return
      }
      this.ctx.sessions.append(session, {
        type: 'tool/call',
        callId: call.id,
        name: call.name,
        args,
      })
      batch.push({ id: call.id, name: call.name, args })
      batchIndexes.push(index)
    })

    if (batch.length > 0) {
      try {
        const executed = await this.ctx.tools.execute(batch, {
          agent,
          question,
          ...(researchDeadline === undefined ? {} : { researchDeadline }),
          ...(signal === undefined ? {} : { signal }),
        })
        executed.forEach((result, offset) => {
          results[batchIndexes[offset]!] = result
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        for (const index of batchIndexes) results[index] ??= toolError(message)
      }
    }

    calls.forEach((call, index) => {
      const result = results[index] ?? toolError(`Tool call ${call.name} produced no result`)
      this.ctx.sessions.append(session, {
        type: 'tool/result',
        message: createToolResultMessage({
          callId: call.id,
          content: result.content,
          isError: result.isError,
        }),
      })
    })
  }
}

/** Throw the stable cancellation failure for this turn. */
function turnAborted(cause?: unknown): HarnessError {
  return new HarnessError(
    'Turn was cancelled',
    'TURN_ABORTED',
    cause === undefined ? undefined : { cause },
  )
}

/** Stop before starting more work when the caller cancelled the turn. */
function throwIfTurnAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw turnAborted(signal.reason)
}

/** Parse model-provided JSON arguments into a record, or `undefined` when malformed. */
function parseToolArguments(raw: string): Record<string, unknown> | undefined {
  if (raw.trim().length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** Build a tool failure result. */
function toolError(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

export default AgentLoop
