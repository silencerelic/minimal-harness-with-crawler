# @agent-crawler/core/agent

The `Agent` handle and the live registry (`ctx.agents`). The handle is only
`{ id, sessionId }`; concrete creation and driving belong to
`@agent-crawler/agent-loop`.

**Role:** Service Definition (`ctx.agents`). **Status:** implemented.

`setFactory()` installs creation as a reversible effect; `create()` delegates,
emits `agent/created` serially, and rolls back on listener failure. `get()` and
`list()` expose the live registry.

Reserved for later: per-agent scoped contexts and ordered teardown of live
agents.
