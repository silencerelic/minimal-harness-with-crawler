# @agent-crawler/plugins/providers/seed

Seed (Doubao)-backed `LlmAdapter` for the `ctx.llm` seam. Volcengine Ark
exposes an OpenAI-compatible chat-completions endpoint, so transport and SSE
parsing are shared with
`src/plugins/providers/openai-compatible/adapter.ts`.

**Role:** Service Provider. **Status:** implemented.

Resolves `apiKey` / `apiKeyEnv` (`ARK_API_KEY` by default) and requires an
explicit `model` (Ark model or endpoint id) at mount time; both failures carry
stable codes (`LLM_CREDENTIAL_MISSING`, `LLM_MODEL_MISSING`). Requests include
`stream_options.include_usage`, and the adapter streams reasoning, text, and
tool-call deltas into the shared block/delta vocabulary.

Mount exactly one LLM adapter per profile. The default `cordis.yml` mounts
DeepSeek; the Seed row is documented beside it as the alternative.
