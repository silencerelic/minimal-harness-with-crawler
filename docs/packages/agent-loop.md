# @agent-crawler/core/agent-loop

The default driver for live agents (`ctx.agentLoop`): claims input, assembles
prompt + admitted tools, streams a model call, dispatches tool calls, and repeats
until the turn owes nothing.

**Role:** Service Provider implementing the `Agent` factory and driving contract.
**Status:** implemented.

`runTurn(agent, { signal })` verifies the agent is still in `ctx.agents`,
commits `turn/start`, streams model steps, dispatches tool batches through
`ctx.tools`, logs assistant/tool events, and always closes the log with
`turn/end` (even when the step limit is hit or the turn is aborted). The agent
factory is installed as a reversible effect.

Cancellation is cooperative. The signal cancels the in-flight
`ctx.llm.stream()` call and every `ctx.tools.execute()` batch. An abort before a
model step throws `TURN_ABORTED` without committing a partial assistant message.
If the assistant already committed tool calls, the loop still dispatches the
batch with the aborted signal so the registry records one result per call, then
throws `TURN_ABORTED` before the next model request. This keeps the session a
valid model history. Provider billing already incurred is not rolled back.

Reserved for later: `agent/pre-step` / `agent/request` waterfalls, failure
recovery, and `agent/turn-stopping`.
