/**
 * Seed (Doubao) implementation of the `LlmAdapter` interface. Volcengine Ark
 * exposes an OpenAI-compatible chat-completions endpoint, so transport and SSE
 * parsing are shared with the other OpenAI-compatible providers.
 * @module @agent-crawler/plugins/providers/seed/adapter
 */

import { OpenAICompatibleAdapter } from '../openai-compatible/adapter.ts'

/** Resolved adapter settings after config defaulting. */
export interface SeedAdapterOptions {
  /** Volcengine Ark API key. */
  readonly apiKey: string
  /** Ark API base URL; the chat endpoint is appended by the adapter. */
  readonly baseURL: string
  /** Ark model or endpoint id. */
  readonly model: string
}

/** Seed (Doubao) chat-completions adapter. */
export class SeedAdapter extends OpenAICompatibleAdapter {
  /**
   * @param options - resolved provider settings.
   */
  constructor(options: SeedAdapterOptions) {
    super({ id: 'seed', label: 'Seed', includeUsage: true, ...options })
  }
}
