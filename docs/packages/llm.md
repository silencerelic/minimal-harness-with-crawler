# @agent-crawler/core/llm

Service Definition for the model access seam (`ctx.llm`). Owns the message,
content-block, tool-schema, and stream vocabulary plus the adapter registry.

**Role:** Service Definition. **Status:** implemented.

`registerAdapter()` is a reversible effect and rejects duplicate ids.
`resolveRoute()` returns the selected provider id and concrete model id for
message attribution. `stream()` requires exactly one adapter and returns the
`llm/stream` waterfall result, so listeners can wrap or replace the call.

Two adapters are available today: `plugins/providers/deepseek` and
`plugins/providers/seed`. Both use the shared OpenAI-compatible transport in
`plugins/providers/openai-compatible`; a profile mounts exactly one of them.

Reserved for later: retry policy and token accounting.
