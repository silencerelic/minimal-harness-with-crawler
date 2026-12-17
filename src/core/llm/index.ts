/**
 * Service Definition for the model access seam (`ctx.llm`): the adapter
 * registry and the waterfall-intercepted streaming call. Adapters are plugins;
 * the loop consumes only this interface.
 * @module @agent-crawler/llm
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { HarnessError } from '../error/index.ts'
import type { GenerateOptions, LlmAdapter, ModelRoute, StreamChunk } from './types.ts'

export { BlockAssembler } from './assembler.ts'
export { createAssistantMessage, createToolResultMessage, createUserMessage } from './message.ts'

export type {
  AssistantContentBlock,
  AssistantContentBlockType,
  AssistantMessage,
  ContentBlock,
  FinishReason,
  FinishReasonMap,
  GenerateOptions,
  ImageBlock,
  LlmAdapter,
  LlmFailure,
  Message,
  MessageId,
  MessageSource,
  ModelMessageSource,
  ModelRoute,
  ReasoningBlock,
  StreamChunk,
  TextBlock,
  TokenUsage,
  ToolCallBlock,
  ToolCallId,
  ToolMessageSource,
  ToolResultMessage,
  ToolSchema,
  UserMessage,
  UserMessageSource,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    llm: LlmRuntime
  }

  interface Events {
    /**
     * Waterfall around every streaming model call. Call `next()` to reach the
     * selected adapter, or yield your own chunks to replace the call entirely.
     * @param options - the full request, already frozen by the loop.
     * @param next - delegates to the next listener, then the adapter.
     * @mode waterfall
     */
    'llm/stream'(
      this: LlmRuntime,
      options: GenerateOptions,
      next: () => AsyncIterable<StreamChunk>,
    ): AsyncIterable<StreamChunk>
  }
}

/**
 * The model access service, registered as `ctx.llm`.
 */
export class LlmRuntime extends Service {
  private readonly adapters = new Map<string, LlmAdapter>()

  /**
   * @param ctx - the owning plugin context.
   */
  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  /**
   * Register a provider adapter. Duplicate ids must fail loud.
   * @param adapter - the provider backend; its `id` is the registry key.
   * @returns the disposer that unregisters the adapter.
   */
  registerAdapter(adapter: LlmAdapter): () => void {
    if (!adapter.id) {
      throw new HarnessError('LLM adapter id must be a non-empty string', 'LLM_INVALID_ADAPTER')
    }
    if (this.adapters.has(adapter.id)) {
      throw new HarnessError(`LLM adapter "${adapter.id}" is already registered`, 'LLM_DUPLICATE_ADAPTER')
    }
    this.adapters.set(adapter.id, adapter)
    return () => {
      if (this.adapters.get(adapter.id) === adapter) this.adapters.delete(adapter.id)
    }
  }

  /**
   * Select the adapter for one call. Exactly one registered adapter is
   * required; silent fallback between providers is never allowed.
   * @returns the sole registered adapter.
   */
  resolve(): LlmAdapter {
    if (this.adapters.size === 0) {
      throw new HarnessError('No LLM adapter is registered; mount a provider plugin', 'LLM_NO_ADAPTER')
    }
    if (this.adapters.size > 1) {
      const ids = [...this.adapters.keys()].join(', ')
      throw new HarnessError(
        `Multiple LLM adapters are registered (${ids}); keep exactly one mounted`,
        'LLM_AMBIGUOUS_ADAPTER',
      )
    }
    return [...this.adapters.values()][0]!
  }

  /**
   * Resolve the provider/model route used to attribute an assistant message.
   *
   * The route is resolved before dispatch. A `llm/stream` interceptor that
   * replaces the call with another provider must therefore declare its own
   * route in Stage 3; until then, the recorded source is the selected adapter.
   * @param model - request model override; omitted means the adapter default.
   * @returns the selected provider id and concrete model id.
   */
  resolveRoute(model?: string): ModelRoute {
    const adapter = this.resolve()
    return {
      provider: adapter.id,
      model: model ?? adapter.defaultModel,
    }
  }

  /**
   * Stream one model call through the `llm/stream` waterfall.
   * @param options - immutable request inputs.
   * @param signal - cancellation forwarded to the adapter.
   * @returns incremental output chunks.
   */
  stream(options: GenerateOptions, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    const adapter = this.resolve()
    return this.ctx.waterfall('llm/stream', options, () => adapter.stream(options, signal))
  }
}

export default LlmRuntime
