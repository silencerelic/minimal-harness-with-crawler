/**
 * Shared OpenAI-compatible chat-completions transport. Provider plugins supply
 * their id, label, credential, endpoint, and model; this module owns wire
 * translation and SSE parsing only.
 * @module @agent-crawler/plugins/providers/openai-compatible/adapter
 */

import { HarnessError } from '../../../core/error/index.ts'
import { isRecord } from '../../../core/util/guards.ts'
import type {
  ContentBlock,
  FinishReason,
  GenerateOptions,
  LlmAdapter,
  Message,
  StreamChunk,
  TokenUsage,
  ToolSchema,
} from '../../../core/llm/index.ts'

/** Resolved settings shared by OpenAI-compatible providers. */
export interface OpenAICompatibleAdapterOptions {
  /** Stable provider id used by `ctx.llm` routing. */
  readonly id: string
  /** Human-readable provider name used in diagnostics. */
  readonly label: string
  /** Provider API key. */
  readonly apiKey: string
  /** API base URL; the chat endpoint is appended by the adapter. */
  readonly baseURL: string
  /** Default model id used when a request omits one. */
  readonly model: string
  /** Request a final usage-only chunk where the provider supports it. */
  readonly includeUsage?: boolean
}

/** One OpenAI-compatible chat message. */
interface WireMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string | null
  readonly tool_calls?: readonly WireToolCall[]
  readonly tool_call_id?: string
}

/** One OpenAI-compatible tool call. */
interface WireToolCall {
  readonly id: string
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly arguments: string
  }
}

/** Accumulator for one streamed tool call. */
interface PartialCall {
  id: string
  name: string
  arguments: string
}

/** OpenAI-compatible chat-completions adapter. */
export class OpenAICompatibleAdapter implements LlmAdapter {
  readonly id: string

  /**
   * @param options - resolved provider settings.
   */
  constructor(readonly options: OpenAICompatibleAdapterOptions) {
    this.id = options.id
  }

  /** Model id used when a request does not override it. */
  get defaultModel(): string {
    return this.options.model
  }

  /**
   * Stream one chat completion.
   * @param options - immutable request inputs.
   * @param signal - cancellation forwarded to the HTTP request.
   * @returns incremental output chunks ending in one `finish` chunk.
   */
  async *stream(options: GenerateOptions, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    const endpoint = `${this.options.baseURL.replace(/\/+$/, '')}/chat/completions`
    const body = buildBody(options, this.options.model, this.options.includeUsage === true)

    const init: RequestInit = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.options.apiKey}`,
      },
      body: JSON.stringify(body),
    }
    if (signal !== undefined) init.signal = signal

    let response: Response
    try {
      response = await globalThis.fetch(endpoint, init)
    } catch (error) {
      throw new HarnessError(
        `${this.options.label} request failed: ${error instanceof Error ? error.message : String(error)}`,
        'LLM_REQUEST_FAILED',
        { cause: error },
      )
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new HarnessError(
        `${this.options.label} returned HTTP ${response.status}: ${detail.slice(0, 500)}`,
        'LLM_HTTP_ERROR',
      )
    }
    if (!response.body) {
      throw new HarnessError(`${this.options.label} returned an empty response body`, 'LLM_EMPTY_RESPONSE')
    }

    yield* parseSse(response.body, this.options.label)
  }
}

/** Build the OpenAI-compatible request body. */
function buildBody(
  options: GenerateOptions,
  defaultModel: string,
  includeUsage: boolean,
): Record<string, unknown> {
  const messages: WireMessage[] = []
  if (options.system !== undefined && options.system.trim().length > 0) {
    messages.push({ role: 'system', content: options.system })
  }
  for (const message of options.messages) {
    messages.push(...toWireMessages(message))
  }

  const body: Record<string, unknown> = {
    model: options.model ?? defaultModel,
    stream: true,
    messages,
  }
  if (includeUsage) {
    body.stream_options = { include_usage: true }
  }
  if (options.tools !== undefined && options.tools.length > 0) {
    body.tools = options.tools.map(toWireTool)
  }
  return body
}

/** Translate one harness message into wire messages. */
function toWireMessages(message: Message): WireMessage[] {
  switch (message.role) {
    case 'user':
      return [{ role: 'user', content: textOf(message.content, 'user') }]
    case 'assistant': {
      const text = textOf(message.content, 'assistant')
      const calls = message.content.filter(isToolCall).map((block): WireToolCall => ({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: block.arguments },
      }))
      if (calls.length > 0) {
        return [{ role: 'assistant', content: text.length > 0 ? text : null, tool_calls: calls }]
      }
      return [{ role: 'assistant', content: text }]
    }
    case 'tool': {
      // `isError` is durable log metadata; the wire tool message has no field for it.
      return [{ role: 'tool', content: textOf(message.content, 'tool'), tool_call_id: message.toolCallId }]
    }
    default: {
      const never: never = message
      throw new HarnessError(`Unknown message: ${JSON.stringify(never)}`, 'LLM_UNKNOWN_ROLE')
    }
  }
}

/**
 * Join the text blocks of one message and reject blocks the role cannot carry.
 * Assistant reasoning is recorded durably but never replayed to the provider.
 */
function textOf(content: readonly ContentBlock[], role: Message['role']): string {
  let text = ''
  for (const block of content) {
    switch (block.type) {
      case 'text': {
        text += block.text
        break
      }
      case 'reasoning': {
        if (role !== 'assistant') {
          throw new HarnessError(`The ${role} role cannot carry reasoning content`, 'LLM_UNSUPPORTED_BLOCK')
        }
        break
      }
      case 'tool-call': {
        if (role !== 'assistant') {
          throw new HarnessError(`The ${role} role cannot carry tool calls`, 'LLM_UNSUPPORTED_BLOCK')
        }
        break
      }
      default: {
        const never: never = block
        throw new HarnessError(`Unsupported content block: ${String(never)}`, 'LLM_UNSUPPORTED_BLOCK')
      }
    }
  }
  return text
}

function isToolCall(block: ContentBlock): block is Extract<ContentBlock, { type: 'tool-call' }> {
  return block.type === 'tool-call'
}

/** Translate one harness tool schema into the wire shape. */
function toWireTool(tool: ToolSchema): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }
}

/** Parse a chat-completions SSE stream into block-indexed harness chunks. */
async function* parseSse(
  stream: ReadableStream<Uint8Array>,
  label: string,
): AsyncIterable<StreamChunk> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const calls = new Map<number, PartialCall>()
  const pending: StreamChunk[] = []
  let buffer = ''
  let finish: FinishReason = { kind: 'stop' }
  let usage: TokenUsage | undefined

  let nextBlockIndex = 0
  let text = ''
  let reasoning = ''
  let textIndex = -1
  let reasoningIndex = -1
  let open: 'text' | 'reasoning' | undefined

  const closeOpen = (): void => {
    if (open === 'text') {
      pending.push({ type: 'block-end', index: textIndex, block: { type: 'text', text } })
    } else if (open === 'reasoning') {
      pending.push({ type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoning } })
    }
    open = undefined
  }

  const openBlock = (type: 'text' | 'reasoning'): void => {
    if (open === type) return
    closeOpen()
    const index = nextBlockIndex++
    if (type === 'text') {
      text = ''
      textIndex = index
    } else {
      reasoning = ''
      reasoningIndex = index
    }
    open = type
    pending.push({ type: 'block-start', index, blockType: type })
  }

  const processLine = (raw: string): void => {
    const line = raw.replace(/\r$/, '')
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (data.length === 0 || data === '[DONE]') return

    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch (error) {
      throw new HarnessError(`${label} stream contained malformed JSON`, 'LLM_BAD_STREAM', { cause: error })
    }
    if (!isRecord(payload)) return

    if (isRecord(payload.usage)) {
      const inputTokens = payload.usage.prompt_tokens
      const outputTokens = payload.usage.completion_tokens
      const totalTokens = payload.usage.total_tokens
      usage = {
        ...(typeof inputTokens === 'number' ? { inputTokens } : {}),
        ...(typeof outputTokens === 'number' ? { outputTokens } : {}),
        ...(typeof totalTokens === 'number' ? { totalTokens } : {}),
      }
    }

    const choices = payload.choices
    if (!Array.isArray(choices) || choices.length === 0) return
    const choice = choices[0]
    if (!isRecord(choice)) return

    const delta = isRecord(choice.delta) ? choice.delta : {}
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
      openBlock('reasoning')
      reasoning += delta.reasoning_content
      pending.push({ type: 'reasoning-delta', index: reasoningIndex, text: delta.reasoning_content })
    }
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      openBlock('text')
      text += delta.content
      pending.push({ type: 'text-delta', index: textIndex, text: delta.content })
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const rawCall of delta.tool_calls) {
        if (!isRecord(rawCall)) continue
        const index = typeof rawCall.index === 'number' ? rawCall.index : 0
        const call = calls.get(index) ?? { id: '', name: '', arguments: '' }
        if (typeof rawCall.id === 'string' && rawCall.id.length > 0) call.id = rawCall.id
        if (isRecord(rawCall.function)) {
          if (typeof rawCall.function.name === 'string') call.name += rawCall.function.name
          if (typeof rawCall.function.arguments === 'string') call.arguments += rawCall.function.arguments
        }
        calls.set(index, call)
      }
    }

    if (typeof choice.finish_reason === 'string') {
      finish = mapFinishReason(choice.finish_reason, label)
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        processLine(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        while (pending.length > 0) yield pending.shift()!
      }
    }
    if (buffer.trim().length > 0) processLine(buffer)
    closeOpen()
    while (pending.length > 0) yield pending.shift()!
  } finally {
    reader.releaseLock()
  }

  const ordered = [...calls.entries()].sort((left, right) => left[0] - right[0])
  for (const [callIndex, call] of ordered) {
    const index = nextBlockIndex++
    const block = {
      type: 'tool-call' as const,
      id: call.id.length > 0 ? call.id : `call_${callIndex}`,
      name: call.name,
      arguments: call.arguments.length > 0 ? call.arguments : '{}',
    }
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield {
      type: 'tool-call-delta',
      index,
      id: block.id,
      ...block.name.length > 0 ? { name: block.name } : {},
      argumentsDelta: block.arguments,
    }
    yield { type: 'block-end', index, block }
  }
  if (ordered.length > 0 && finish.kind === 'stop') finish = { kind: 'tool-calls' }

  if (usage !== undefined) yield { type: 'usage', usage }
  yield { type: 'finish', reason: finish }
}

/** Map an OpenAI finish reason onto the harness vocabulary. */
function mapFinishReason(reason: string, label: string): FinishReason {
  switch (reason) {
    case 'stop':
      return { kind: 'stop' }
    case 'tool_calls':
      return { kind: 'tool-calls' }
    case 'length':
      return { kind: 'max-tokens' }
    default:
      return {
        kind: 'error',
        failure: {
          message: `${label} returned unrecognized finish reason "${reason}"`,
          code: 'LLM_UNKNOWN_FINISH_REASON',
        },
      }
  }
}
