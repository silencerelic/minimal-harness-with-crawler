/**
 * DeepSeek implementation of the `LlmAdapter` interface. The chat-completions
 * endpoint is OpenAI-compatible, so transport and SSE parsing are shared with
 * the other OpenAI-compatible providers.
 * @module @agent-crawler/plugins/providers/deepseek/adapter
 */

import { OpenAICompatibleAdapter } from '../openai-compatible/adapter.ts'

/** Resolved adapter settings after config defaulting. */
export interface DeepseekAdapterOptions {
  /** Provider API key. */
  readonly apiKey: string
  /** API base URL; the chat endpoint is appended by the adapter. */
  readonly baseURL: string
  /** Default model id used when a request omits one. */
  readonly model: string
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
