# @agent-crawler/core/llm

Service Definition for the model access seam (`ctx.llm`). Owns the message,
content-block, tool-schema, and stream vocabulary plus the adapter registry.

**Role:** Service Definition. **Status:** implemented.

`registerAdapter()` is a reversible effect and rejects duplicate ids.
`resolveRoute()` returns the selected provider id and concrete model id for
message attribution. `stream()` requires exactly one adapter and returns the
`llm/stream` waterfall result, so listeners can wrap or replace the call.

`ContentBlock` is `text | reasoning | tool-call | image`. User messages and
tool results can carry `ImageBlock` values with a MIME type and base64 bytes.
The OpenAI-compatible adapter projects recorded tool images into
`image_url` inputs after the batch's matching tool responses. With
`supportsImages` off, the adapter keeps tool text and an image placeholder.
Unsupported user-supplied images produce `LLM_UNSUPPORTED_MODALITY`.

One adapter is available today: `plugins/providers/deepseek`. It uses the shared
OpenAI-compatible transport in `plugins/providers/openai-compatible`; a profile
mounts exactly one adapter.

The shared transport supports opt-in HTTP gateway retries through the
[DeepSeek profile settings](llm-deepseek.md). Turn and tool execution stay
outside the retry loop.

The turn driver identifies normal tool-enabled requests as `research` and
the reserved tool-free request as `final`. Adapters can use that phase when
resolving optional generation settings.
