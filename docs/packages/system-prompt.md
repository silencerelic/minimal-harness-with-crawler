# @agent-crawler/core/system-prompt

Ordered prompt sections assembled per step (`ctx.systemPrompt`). Tool packages
contribute guidance through `section()`; the loop calls `assemble()`.

**Role:** Service Definition (`ctx.systemPrompt`). **Status:** implemented.

`section()` registers a named, ordered contribution as a reversible effect;
`assemble()` sorts by order then name and appends optional runtime context
(e.g. `cwd`). Duplicate section names fail loud.

The loop supplies the current turn's recorded user text as `question` to
prompt section functions. It keeps the same question when the deadline appends
a finalization request. The web plugin derives calendar boundaries from this
text without copying arbitrary user text into the system prompt.

The loop also supplies the optional `sessionId` for sections that need
session context.

The web plugin contributes the same historical count policy to normal model
steps and tool-free finalization. The policy uses the question to scope the
guidance. Observed subjects and values are stored in the tool results.

Reserved for later: scope-aware visibility and rebuild at the
`agent/pre-step` boundary.
