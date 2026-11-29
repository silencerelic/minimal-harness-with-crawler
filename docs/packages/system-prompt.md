# @agent-crawler/core/system-prompt

Ordered prompt sections assembled per step (`ctx.systemPrompt`). Tool packages
contribute guidance through `section()`; the loop calls `assemble()`.

**Role:** Service Definition (`ctx.systemPrompt`). **Status:** implemented.

`section()` registers a named, ordered contribution as a reversible effect;
`assemble()` sorts by order then name and appends optional runtime context
(e.g. `cwd`). Duplicate section names fail loud.

Reserved for later: scope-aware visibility and rebuild at the
`agent/pre-step` boundary.
