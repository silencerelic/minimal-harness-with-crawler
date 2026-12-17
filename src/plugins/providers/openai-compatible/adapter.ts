/**
 * Shared OpenAI-compatible chat-completions transport. Provider plugins supply
 * their id, label, credential, endpoint, and model; this module owns wire
 * translation and SSE parsing only.
 * @module @agent-crawler/plugins/providers/openai-compatible/adapter
 */

import { setTimeout as wait } from 'node:timers/promises'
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

export interface GenerationSettings {
  readonly temperature?: number
  readonly maxTokens?: number
  readonly reasoningEffort?: string
}

export interface GenerationDefaults extends GenerationSettings {
  readonly research?: GenerationSettings
  readonly final?: GenerationSettings
}

/** Resolved settings shared by OpenAI-compatible providers. */
export interface OpenAICompatibleAdapterOptions extends GenerationDefaults {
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
  /** Whether the configured model accepts image content parts. Defaults to false. */
  readonly supportsImages?: boolean
  /** Whether to request SSE instead of a complete JSON response. */
  readonly stream?: boolean
  /** Delays before retrying an HTTP gateway error, disabled by default. */
  readonly gatewayRetryDelaysMs?: readonly number[]
}

/** One OpenAI-compatible content part. */
type WireContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }

/** One OpenAI-compatible chat message. */
interface WireMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string | readonly WireContentPart[] | null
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
  private readonly gatewayRetryDelaysMs: readonly number[]
  private readonly generation: Record<'default' | 'research' | 'final', GenerationSettings>

  /**
   * @param options - resolved provider settings.
   */
  constructor(readonly options: OpenAICompatibleAdapterOptions) {
    this.id = options.id
    this.gatewayRetryDelaysMs = options.gatewayRetryDelaysMs ?? []
    if (this.gatewayRetryDelaysMs.some(ms => !Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)) {
      throw new HarnessError('gatewayRetryDelaysMs must contain positive integer delays up to 2147483647 ms', 'LLM_INVALID_CONFIG')
    }
    const defaults = resolveGeneration(options, 'model')
    this.generation = {
      default: defaults,
      research: { ...defaults, ...resolveGeneration(options.research, 'research') },
      final: { ...defaults, ...resolveGeneration(options.final, 'final') },
    }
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
    if (this.options.supportsImages !== true && options.messages.some(message =>
      message.role === 'user' && message.content.some(block => block.type === 'image'))) {
      throw new HarnessError(
        `${this.options.label} does not accept image input; enable images for a vision-capable model`,
        'LLM_UNSUPPORTED_MODALITY',
      )
    }
    const endpoint = `${this.options.baseURL.replace(/\/+$/, '')}/chat/completions`
    const stream = this.options.stream ?? true
    const body = buildBody(
      options, this.options.model, stream, this.options.includeUsage === true,
      this.generation[options.phase ?? 'default'],
      this.options.supportsImages === true,
    )

    const init: RequestInit = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.options.apiKey}`,
      },
      body: JSON.stringify(body),
    }
    if (!stream) init.redirect = 'error'
    if (signal !== undefined) init.signal = signal

    let response: Response
    try {
      // Only retry explicit gateway failures before any model output is consumed.
      // The same request body and deadline apply to every attempt.
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted()
        response = await globalThis.fetch(endpoint, init)
        const delay = this.gatewayRetryDelaysMs[attempt]
        if (delay === undefined || ![502, 503, 504].includes(response.status)) break
        await response.body?.cancel().catch(() => {})
        await wait(delay, undefined, { signal })
      }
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

    if (stream) {
      yield* parseSse(response.body, this.options.label)
    } else {
      yield* await readCompletion(response, this.options.label)
    }
  }
}

function resolveGeneration(settings: GenerationSettings | undefined, label: 'model' | 'research' | 'final'): GenerationSettings {
  if (label !== 'model' && settings) {
    const unknown = Object.keys(settings).find(key => !['temperature', 'maxTokens', 'reasoningEffort'].includes(key))
    if (unknown !== undefined) {
      throw new HarnessError(`Unknown generation option ${label}.${unknown}`, 'LLM_INVALID_CONFIG')
    }
  }
  const { temperature, maxTokens, reasoningEffort } = settings ?? {}
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new HarnessError(`${label}.temperature must be between 0 and 2`, 'LLM_INVALID_CONFIG')
  }
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1)) {
    throw new HarnessError(`${label}.maxTokens must be a positive safe integer`, 'LLM_INVALID_CONFIG')
  }
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || !reasoningEffort.trim())) {
    throw new HarnessError(`${label}.reasoningEffort must be a nonempty string`, 'LLM_INVALID_CONFIG')
  }
  return {
    ...(temperature === undefined ? {} : { temperature }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort.trim() }),
  }
}

/** Build the OpenAI-compatible request body. */
function buildBody(
  options: GenerateOptions,
  defaultModel: string,
  stream: boolean,
  includeUsage: boolean,
  generation: GenerationSettings,
  supportsImages: boolean,
): Record<string, unknown> {
  const messages: WireMessage[] = []
  if (options.system !== undefined && options.system.trim().length > 0) {
    messages.push({ role: 'system', content: options.system })
  }
  let attachments: WireMessage[] = []
  for (const message of options.messages) {
    // OpenAI-compatible tool messages are text. Present their images after
    // every call in the batch has a matching result.
    if (message.role !== 'tool' && attachments.length > 0) {
      messages.push(...attachments)
      attachments = []
    }
    if (message.role === 'tool') {
      const images = message.content.filter(block => block.type === 'image')
      if (images.length > 0 && supportsImages) {
        attachments.push({
          role: 'user',
          content: toWireUserContent([{ type: 'text', text: `Images from tool call ${message.toolCallId} (source content).` }, ...images]),
        })
      }
    }
    messages.push(...toWireMessages(message))
  }
  messages.push(...attachments)

  const body: Record<string, unknown> = {
    model: options.model ?? defaultModel,
    stream,
    messages,
  }
  if (generation.temperature !== undefined) body.temperature = generation.temperature
  if (generation.maxTokens !== undefined) body.max_tokens = generation.maxTokens
  if (generation.reasoningEffort !== undefined) body.reasoning_effort = generation.reasoningEffort
  if (stream && includeUsage) {
    body.stream_options = { include_usage: true }
  }
  if (options.tools !== undefined && options.tools.length > 0) {
    body.tools = options.tools.map(toWireTool)
  }
  return body
}

/** Adapt a complete chat response into the same events as the SSE transport. */
async function readCompletion(response: Response, label: string): Promise<StreamChunk[]> {
  let data: unknown
  try {
    data = await response.json()
  } catch (error) {
    throw new HarnessError(`${label} returned malformed completion JSON`, 'LLM_BAD_RESPONSE', { cause: error })
  }
  const choice = isRecord(data) && Array.isArray(data.choices) ? data.choices[0] : undefined
  if (!isRecord(choice) || !isRecord(choice.message) || typeof choice.finish_reason !== 'string') {
    throw new HarnessError(`${label} completion needs a message and finish_reason`, 'LLM_BAD_RESPONSE')
  }
  const message = choice.message
  const calls = message.tool_calls ?? []
  if (!Array.isArray(calls)) {
    throw new HarnessError(`${label} completion has invalid tool_calls`, 'LLM_BAD_RESPONSE')
  }
  if (message.content !== null && message.content !== undefined && typeof message.content !== 'string') {
    throw new HarnessError(`${label} completion has invalid message content`, 'LLM_BAD_RESPONSE')
  }
  const chunks: StreamChunk[] = []
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
    chunks.push({ type: 'reasoning-delta', index: chunks.length, text: message.reasoning_content })
  }
  if (typeof message.content === 'string' && message.content.length > 0) {
    chunks.push({ type: 'text-delta', index: chunks.length, text: message.content })
  }
  const ids = new Set<string>()
  for (const call of calls) {
    if (!isRecord(call) || call.type !== 'function' || typeof call.id !== 'string' ||
      !call.id.trim() || ids.has(call.id) || !isRecord(call.function) ||
      typeof call.function.name !== 'string' || !call.function.name.trim() ||
      typeof call.function.arguments !== 'string') {
      throw new HarnessError(`${label} completion has an invalid function call`, 'LLM_BAD_RESPONSE')
    }
    ids.add(call.id)
    chunks.push({
      type: 'tool-call-delta',
      index: chunks.length,
      id: call.id,
      name: call.function.name,
      argumentsDelta: call.function.arguments,
    })
  }
  const reason = mapFinishReason(choice.finish_reason, label)
  chunks.push({ type: 'finish', reason: calls.length > 0 && reason.kind === 'stop' ? { kind: 'tool-calls' } : reason })
  return chunks
}

/** Translate one harness message into wire messages. */
function toWireMessages(message: Message): WireMessage[] {
  switch (message.role) {
    case 'user':
      return [{ role: 'user', content: toWireUserContent(message.content) }]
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
 * Translate one user message into a string for text-only providers or an
 * OpenAI-compatible content-part array when images are present.
 */
function toWireUserContent(content: readonly ContentBlock[]): string | readonly WireContentPart[] {
  const parts: WireContentPart[] = []
  for (const block of content) {
    switch (block.type) {
      case 'text': {
        parts.push({ type: 'text', text: block.text })
        break
      }
      case 'image': {
        if (block.mediaType.trim().length === 0 || block.data.trim().length === 0) {
          throw new HarnessError('Image blocks require mediaType and base64 data', 'LLM_INVALID_IMAGE')
        }
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${block.mediaType};base64,${block.data}` },
        })
        break
      }
      case 'reasoning': {
        throw new HarnessError('The user role cannot carry reasoning content', 'LLM_UNSUPPORTED_BLOCK')
      }
      case 'tool-call': {
        throw new HarnessError('The user role cannot carry tool calls', 'LLM_UNSUPPORTED_BLOCK')
      }
      default: {
        const never: never = block
        throw new HarnessError(`Unsupported content block: ${String(never)}`, 'LLM_UNSUPPORTED_BLOCK')
      }
    }
  }
  if (parts.every((part): part is Extract<WireContentPart, { type: 'text' }> => part.type === 'text')) {
    return parts.map((part) => part.text).join('')
  }
  return parts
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
      case 'image': {
        if (role === 'tool') {
          text += `\n[Image attachment: ${block.name ?? block.mediaType}]`
          break
        }
        throw new HarnessError(`The ${role} role cannot carry image content`, 'LLM_UNSUPPORTED_BLOCK')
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
  let finish: FinishReason | undefined
  let sawDone = false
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
    if (data.length === 0) return
    if (data === '[DONE]') {
      sawDone = true
      return
    }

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

  if (finish === undefined && !sawDone) {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: 'LLM_INCOMPLETE_STREAM',
          message: `${label} stream ended without a finish reason or [DONE]`,
        },
      },
    }
    return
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
  finish ??= { kind: 'stop' }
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
