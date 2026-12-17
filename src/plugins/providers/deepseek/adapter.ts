/**
 * DeepSeek implementation of the `LlmAdapter` interface. The chat-completions
 * endpoint is OpenAI-compatible, so transport and SSE parsing are shared with
 * the other OpenAI-compatible providers.
 * @module @agent-crawler/plugins/providers/deepseek/adapter
 */

import { OpenAICompatibleAdapter } from '../openai-compatible/adapter.ts'
import type { GenerationDefaults } from '../openai-compatible/adapter.ts'

/** Resolved adapter settings after config defaulting. */
export interface DeepseekAdapterOptions extends GenerationDefaults {
  /** Provider API key. */
  readonly apiKey: string
  /** API base URL; the chat endpoint is appended by the adapter. */
  readonly baseURL: string
  /** Default model id used when a request omits one. */
  readonly model: string
  /** Whether the configured model accepts image content parts. */
  readonly supportsImages?: boolean
  /** Whether to request SSE instead of a complete JSON response. */
  readonly stream?: boolean
  /** Backoff for explicit gateway failures before any model output. */
  readonly gatewayRetryDelaysMs?: readonly number[]
}

/** DeepSeek chat-completions adapter. */
export class DeepseekAdapter extends OpenAICompatibleAdapter {
  /**
   * @param options - resolved provider settings.
   */
  constructor(options: DeepseekAdapterOptions) {
    super({ id: 'deepseek', label: 'DeepSeek', ...options })
  }
}
