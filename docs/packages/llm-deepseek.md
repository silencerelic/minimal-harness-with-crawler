# @agent-crawler/plugins/providers/deepseek

DeepSeek-backed `LlmAdapter` for the `ctx.llm` seam. Owns provider identity and
configuration only; transport and wire-format translation live in the shared
`src/plugins/providers/openai-compatible/adapter.ts`, while prompt assembly
and tool dispatch stay above the adapter.

**Role:** Service Provider. **Status:** implemented.

Resolves credentials from `apiKey` or `apiKeyEnv` at mount time and fails loud
when absent. Streams OpenAI-compatible SSE, accumulates `tool_call` deltas into
complete calls, and maps finish reasons to the shared vocabulary.
An SSE stream that reaches EOF before a `finish_reason` or `[DONE]` yields a
stream error. Text already received remains available to the session trace.

`stream: false` requests a complete chat-completions JSON response. `acd-bench`
sets this for the platform gateway. Regular chat defaults to SSE.

The profile accepts optional `temperature` (0–2), `maxTokens` (positive
integer) and `reasoningEffort` (a value supported by the model gateway).
Use the same field names under `research` or `final` to override individual
settings for that phase.

```yaml
    temperature: 0.5
    research:
      maxTokens: 4096
    final:
      temperature: 0
      maxTokens: 1024
```

These keys map to `temperature`, `max_tokens` and `reasoning_effort` on the
wire. Omitted settings use the gateway's defaults. The `final` settings
apply to the reserved tool-free model call after the research deadline or
step budget. When the model answers during an ordinary tool-enabled step,
that call uses the `research` settings. Gateway support varies by model.

`images: true` enables user image content parts (`image_url` data URLs). The
default profile requests `deepseek-flash` with images enabled. DeepSeek lists
vision support for this model. For a text-only model, disable `images` to keep
the fail-fast behavior.

`gatewayRetryDelaysMs` defaults to an empty list. The shared transport waits
one positive integer delay per retry for HTTP 502, 503 or 504 before reading
model output. The original abort signal covers requests and waits. Network
exceptions, invalid completions and other HTTP statuses are not retried.
