# @agent-crawler/core/tools

Scoped tool registry and the guarded execution pipeline (`ctx.tools`).

**Role:** Service Definition. **Status:** implemented.

`register()` returns a disposer and rejects duplicate names; `schemas()` feeds
the model request; `execute()` validates arguments against a JSON-schema
subset, runs the `tools/pre-execute` → `tools/execute` → `tools/post-execute`
waterfalls, bounds concurrency, preserves model order, and normalizes unknown
tools, invalid arguments, throws, and timeouts into error results.

`execute(calls, { signal })` forwards cancellation through `ToolRunContext`.
Queued calls are closed with a `cancelled` error result instead of starting, and
running tools receive the aborted signal. Every call still gets exactly one
result, which keeps an interrupted tool batch replayable.

The agent loop passes the current turn's recorded user text through the
optional `question` field in `ExecuteOptions` and `ToolRunContext`. This lets
tools use the same question as prompt assembly throughout a turn. The model
cannot set this field through tool arguments.

Bench calls can also include a `researchDeadline`, expressed in Unix
milliseconds. Tools can report time remaining or skip a late fallback.
`ToolImageResult` lets a tool return text with validated image blocks.
The execution pipeline includes both in the corresponding session result.

Reserved for later: scope-aware registration and step-time activation.
