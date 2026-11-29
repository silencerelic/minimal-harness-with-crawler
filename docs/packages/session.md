# @agent-crawler/core/session

Append-only `SessionEvent` log and the `deriveMessages()` projection into model
history. The log is the source of truth: anything model-visible must be
reconstructable from it.

**Role:** Service Definition (`ctx.sessions`). **Status:** implemented
(in-memory).

`create()` allocates an id and metadata; `append()` assigns a monotonic `seq`
and emits `session/event`; `events()` returns a snapshot. User, assistant, and
tool-result events carry identified `Message` objects; `deriveMessages()` returns
those messages in log order, preserving their ids and sources. A tool result is
already a `role: 'tool'` message, not a content-block wrapper.

Reserved for later: durable JSONL persistence, replay, and fork/resume.
