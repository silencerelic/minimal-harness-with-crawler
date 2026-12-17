/**
 * Message, tool-schema, and streaming vocabulary shared by the LLM seam and its
 * adapters. Adapters translate provider wire formats into these types; the
 * agent loop and tool registry never see a provider-specific shape.
 *
 * The stream shape follows the upstream `dsh-llm` block/delta protocol: blocks
 * are identified by a dense index, deltas accumulate into them, and
 * `block-end` carries the authoritative assembled block. Consumers use
 * `BlockAssembler` instead of pattern-matching provider deltas themselves.
 * @module @agent-crawler/llm/types
 */

/** Serializable provider or transport failure facts. */
export interface LlmFailure {
  /** Human-readable provider or transport failure. */
  readonly message: string
  /** Stable provider-neutral machine-routing code. */
  readonly code: string
  /** HTTP status returned by the provider, when available. */
  readonly status?: number
  /** Provider-requested delay in milliseconds, when valid and available. */
  readonly providerRetryAfterMs?: number
  /** Opaque provider-issued request identifier for diagnostics. */
  readonly requestId?: string
}

/** A text block. */
export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

/** A reasoning block. Reasoning is recorded but never replayed to the wire. */
export interface ReasoningBlock {
  readonly type: 'reasoning'
  readonly text: string
}

/** A tool invocation requested by the model. */
export interface ToolCallBlock {
  readonly type: 'tool-call'
  /** Provider-issued call id; correlates with the matching tool result. */
  readonly id: string
  readonly name: string
  /** Raw JSON string as produced by the model. */
  readonly arguments: string
}

/**
 * An image supplied by the user or a tool. The payload is base64-encoded without a
 * `data:` prefix; adapters that support vision build the provider URL.
 */
export interface ImageBlock {
  readonly type: 'image'
  /** MIME type, for example `image/png` or `image/jpeg`. */
  readonly mediaType: string
  /** Base64-encoded image bytes without a `data:` prefix. */
  readonly data: string
  /** Original file name, when the image came from disk. */
  readonly name?: string
}

/** One content block inside a model request or response. */
export type ContentBlock = TextBlock | ReasoningBlock | ToolCallBlock | ImageBlock

/** Block types a provider may stream into an assistant message. */
export type AssistantContentBlock = Extract<
  ContentBlock,
  { type: 'text' } | { type: 'reasoning' } | { type: 'tool-call' }
>

/** Block type tag carried by `block-start` and used by the assembler. */
export type AssistantContentBlockType = AssistantContentBlock['type']

/** A model-visible tool declaration. */
export interface ToolSchema {
  /** Stable tool name used in model output and registry lookup. */
  readonly name: string
  /** Model-facing description of what the tool does and when to use it. */
  readonly description: string
  /** JSON Schema object describing the tool arguments. */
  readonly parameters: Readonly<Record<string, unknown>>
}

/** Stable identity of one persisted message. */
export type MessageId = string

/** Provider-issued identity of one tool call. */
export type ToolCallId = string

/** Source of a message authored by the user or injected as user input. */
export interface UserMessageSource {
  readonly kind: 'user'
}

/** Source of an assistant message produced by a routed model. */
export interface ModelMessageSource {
  readonly kind: 'model'
  /** Provider route that produced the message. */
  readonly provider: string
  /** Provider model id that produced the message. */
  readonly model: string
}

/** Source of a tool-role message carrying one tool result. */
export interface ToolMessageSource {
  readonly kind: 'tool'
  readonly callId: ToolCallId
}

/** Any known message source; switch on `kind`. */
export type MessageSource = UserMessageSource | ModelMessageSource | ToolMessageSource

/** Shared immutable fields of every conversation message. */
interface MessageBase {
  /** Stable identity preserved across every representation boundary. */
  readonly id: MessageId
  /** Exact model-facing blocks. */
  readonly content: readonly ContentBlock[]
  /** Producer-supplied source. */
  readonly source: MessageSource
}

/** A user-role message, whether typed by a human or injected by the harness. */
export interface UserMessage extends MessageBase {
  readonly role: 'user'
  readonly source: UserMessageSource
}

/** A model-produced assistant message. */
export interface AssistantMessage extends MessageBase {
  readonly role: 'assistant'
  readonly source: ModelMessageSource
}

/** A first-class tool-role message carrying the result of one invocation. */
export interface ToolResultMessage extends MessageBase {
  readonly role: 'tool'
  readonly source: ToolMessageSource
  /** Provider-issued id of the tool call this message answers. */
  readonly toolCallId: ToolCallId
  /** Whether the tool invocation failed. */
  readonly isError?: boolean
}

/** The conversation messages persisted by the session log. */
export type Message = UserMessage | AssistantMessage | ToolResultMessage

/** The provider/model route selected for one model call. */
export interface ModelRoute {
  readonly provider: string
  readonly model: string
}

/** Token accounting reported by an adapter when the provider exposes it. */
export interface TokenUsage {
  /** Prompt tokens, when reported. */
  readonly inputTokens?: number
  /** Completion tokens, when reported. */
  readonly outputTokens?: number
  /** Total tokens, when the provider reports an authoritative total. */
  readonly totalTokens?: number
  /** Cached prompt tokens read, when reported. */
  readonly cacheReadTokens?: number
  /** Cached prompt tokens written, when reported. */
  readonly cacheWriteTokens?: number
  /** Reasoning tokens, when reported. */
  readonly reasoningTokens?: number
}

/**
 * Why one completion ended. Merge-extensible by declaration merging on
 * {@link FinishReasonMap}, mirroring the upstream vocabulary.
 */
export interface FinishReasonMap {
  'stop': { readonly kind: 'stop' }
  'tool-calls': { readonly kind: 'tool-calls' }
  'max-tokens': { readonly kind: 'max-tokens' }
  'aborted': { readonly kind: 'aborted'; readonly failure: LlmFailure }
  'error': { readonly kind: 'error'; readonly failure: LlmFailure }
}

/** Any known finish reason; switch on `kind` and fall through unknowns. */
export type FinishReason = FinishReasonMap[keyof FinishReasonMap]

/**
 * Raw streaming protocol emitted by adapters.
 *
 * Deltas correlate by block index. `block-end` carries the assembled block;
 * adapters may omit block framing and emit deltas only, which the assembler
 * tolerates. Tool arguments remain raw JSON strings.
 */
export type StreamChunk =
  | { readonly type: 'block-start'; readonly index: number; readonly blockType: AssistantContentBlockType }
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly index: number; readonly text: string }
  | {
    readonly type: 'tool-call-delta'
    readonly index: number
    readonly id: string
    readonly name?: string
    readonly argumentsDelta: string
  }
  | { readonly type: 'block-end'; readonly index: number; readonly block: AssistantContentBlock }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  | { readonly type: 'finish'; readonly reason: FinishReason }

/** Immutable inputs of one streaming model call. */
export interface GenerateOptions {
  /** Frozen system prompt assembled for this step. */
  readonly system?: string
  /** Model history derived from the session log. */
  readonly messages: readonly Message[]
  /** Tools admitted for this step. */
  readonly tools?: readonly ToolSchema[]
  /** Provider model id; omitted means the adapter default. */
  readonly model?: string
  /** Request phase for adapter-specific generation defaults. */
  readonly phase?: 'research' | 'final'
}

/**
 * A provider backend registered on `ctx.llm`. Implementations own transport and
 * wire-format translation and HTTP retries. Assembly and prompt construction
 * live above them.
 */
export interface LlmAdapter {
  /** Stable adapter id, unique within one `ctx.llm` registry. */
  readonly id: string
  /** Model id used when a request omits `model`. */
  readonly defaultModel: string
  /**
   * Stream one model call.
   * @param options - immutable request inputs.
   * @param signal - cancellation forwarded to the provider.
   * @returns incremental output chunks ending in one `finish` chunk.
   */
  stream(options: GenerateOptions, signal?: AbortSignal): AsyncIterable<StreamChunk>
}
