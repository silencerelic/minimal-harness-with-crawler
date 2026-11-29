# @agent-crawler/plugins/providers/deepseek

DeepSeek-backed `LlmAdapter` for the `ctx.llm` seam. Owns provider identity and
configuration only; transport and wire-format translation live in the shared
`src/plugins/providers/openai-compatible/adapter.ts`, while retries, prompt
assembly, and tool dispatch stay above the adapter.

**Role:** Service Provider. **Status:** implemented.

Resolves credentials from `apiKey` or `apiKeyEnv` at mount time and fails loud
when absent. Streams OpenAI-compatible SSE, accumulates `tool_call` deltas into
complete calls, and maps finish reasons to the shared vocabulary.

Reserved for later: retry policy.
