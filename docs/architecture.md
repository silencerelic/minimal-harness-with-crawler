# Architecture

This tree reproduces the DeepSeek Harness layering in miniature, with every
layer implemented at a minimal scale. It assumes familiarity with Cordis; see the upstream
[Cordis primer](https://github.com/deepseek-ai/deepseek-harness/blob/main/docs/cordis-primer.md)
and [architecture](https://github.com/deepseek-ai/deepseek-harness/blob/main/docs/architecture.md).

## Everything is a plugin

A running `acd` is a plugin tree composed from `profiles/cordis.yml`. There is no
privileged runtime tier: the model adapter, tool registry, session log, and the
agent loop itself are plugins. `src/core/` is the contract-and-service layer in
the source tree, not an unremovable runtime. Replacing a row replaces the
capability.

Every plugin either exports `{ name, inject, Config, apply }` or default-exports
a `Service` subclass. Services claim a stable context key (`ctx.llm`,
`ctx.tools`, `ctx.web`, …); consumers name services in `inject` and find them by
key instead of importing a concrete implementation.

## Core and plugins

`src/core/` owns the public contracts and the services that implement the
registries: `llm`, `web`, `crawl`, `timeline`, `fs`, `tools`, `session`, `system-prompt`,
`agent`, and `agent-loop`. `src/plugins/` owns concrete contributions:
model, fetch, and filesystem providers under `plugins/providers/`, search
providers under `plugins/websearch/`, and model-visible tools under
`plugins/tools/`. A plugin imports only core contracts and injects the services
it needs; core never imports a plugin. Shared implementation helpers such as
`plugins/providers/openai-compatible/` are libraries, not registered plugins.

## Services

| Service | Owner module | Responsibility |
|---|---|---|
| `ctx.sessions` | `src/core/session` | Append-only `SessionEvent` log; `deriveMessages()` projects model history |
| `ctx.systemPrompt` | `src/core/system-prompt` | Ordered prompt sections and assembly |
| `ctx.tools` | `src/core/tools` | Scoped tool registry; guarded execution pipeline |
| `ctx.timeline` | `src/core/timeline` | [Time ranges, event identity and conditional arithmetic](packages/timeline.md) |
| `ctx.agents` | `src/core/agent` | `Agent` handle and live registry; `agent/created` |
| `ctx.agentLoop` | `src/core/agent-loop` | Default turn/step driver |
| `ctx.llm` | `src/core/llm` | Message/stream vocabulary and `LlmAdapter` seam |
| `ctx.web` | `src/core/web` | `WebSearchProvider` / `WebFetchProvider` seam |
| `ctx.crawl` | `src/core/crawl` | Bounded topic crawl, dedupe, rule extraction, JSONL provenance |
| `ctx.fs` | `src/core/fs` | `FsProvider` seam |

## Capability seams

A seam has three roles. A module may combine roles, but a seam is complete only
with a definition, at least one provider, and a consumer.

```text
web seam
  Definition   src/core/web            ctx.web registries + selection + fusion + fetch fallback
  Providers    src/plugins/websearch/deepseek
               src/plugins/websearch/brave
               src/plugins/websearch/tavily
               src/plugins/websearch/serper
               src/plugins/providers/web-fetch-http
               src/plugins/providers/web-fetch-firecrawl
  Consumer     src/plugins/tools/web   web_search / web_fetch tools

crawl seam
  Definition   src/core/crawl           ctx.crawl service
  Providers    src/core/web (search + fetch) via ctx.web
  Helpers      src/core/extract         rule-based title/text/link/meta extraction
  Consumer     src/plugins/tools/crawl  crawl_topic tool
  Consumer     src/plugins/tools/timeline  build_timeline and calculate_changes

fs seam
  Definition   src/core/fs              ctx.fs registry
  Provider     src/plugins/providers/fs-local
  Consumer     src/plugins/tools/fs     read tool

llm seam
  Definition   src/core/llm            ctx.llm adapter registry
  Provider     src/plugins/providers/deepseek
  Shared       src/plugins/providers/openai-compatible (transport library)
  Consumer     src/core/agent-loop     streaming requests
```

Provider selection is resolved at execution time and rejects ambiguity: a
configured id wins; otherwise exactly one usable provider is required. Without a
usable provider the consumer receives a structured error, never a silent
fallback. For search, an explicit `searchProviders` list selects fused mode:
the seam fans out with bounded concurrency, dedupes canonical URLs, applies
`merge` or RRF ordering, and reports per-backend outcomes instead of hiding
partial failures. An explicit `fetchProviders` list enables ordered fallback.
Chat and Bench try Firecrawl first and can then use public HTTP for unusable
responses or transient failures. Request cancellation, invalid URLs and
target access restrictions end the chain. The web tool layer retains reusable
observations within the turn and records its model-visible results in the session.

## Turn flow

```text
user input appended by the caller via ctx.sessions.append
turn/start
  assemble prompt sections + admitted tool schemas
  -> llm/stream (waterfall)                     model output
  -> assistant/message
  if tool calls are owed:
     -> tool/call* -> tools/pre-execute
                   -> tools/execute
                   -> tools/post-execute -> tool/result*
     -> next model step (bounded by maxSteps)
turn/end
```

`turn/*`, `user/message`, `assistant/message`, and `tool/*` are durable session
events; there are no separate `step/*` events. `llm/stream`, `tools/pre-execute`,
`tools/execute`, and `tools/post-execute` are waterfalls: listeners that do not
own the decision must call `next()`.

The model stream uses the upstream block/delta vocabulary: adapters emit
`block-start`, indexed `*-delta`, and `block-end` frames, plus optional `usage`
and a terminal `finish`. `BlockAssembler` in `src/core/llm/assembler.ts` owns the
chunk-to-block decision; the loop reads assembled blocks instead of parsing
provider deltas itself. Provider SSE translation therefore stays in the
adapter, and `src/core/agent-loop` only sees complete assistant content.

`user/message`, `assistant/message`, and `tool/result` carry identified
`Message` objects rather than loose content blocks. An assistant message records
the provider/model route resolved for that step; a tool message carries its
`toolCallId` and `isError` directly. Identity is assigned once when the message
is appended, and `deriveMessages()` returns the stored messages unchanged, so
repeated projections preserve the same ids. Tool results are no longer
fabricated as `tool-result` content blocks.

Callers append a durable `user/message` to the session before `runTurn()`;
there is no second input channel, so model-visible ⟺ logged holds for every
input path, including the interactive CLI.

`runTurn(agent, { signal })` forwards cancellation to `ctx.llm.stream()` and
`ctx.tools.execute()`. An abort stops before the next model step. If the
assistant already committed tool calls, the loop still closes the batch with one
result per call before throwing `TURN_ABORTED`, so the next request never sees a
tool call without its result. The turn still commits `turn/end`.

## Topic crawl flow

```text
topic
  -> rule-generated or request-supplied queries
  -> ctx.web.search per query (bounded concurrency)
  -> canonical seed URLs (dedupe)
  -> ctx.web.fetch (global concurrency cap, one request at a time per host;
                    optional ordered provider fallback, e.g. Firecrawl -> HTTP)
  -> src/core/extract (title, text, links, metadata)
  -> quality gate (minTextChars, verification interstitials -> failure records)
  -> same-site links, up to maxDepth, bounded by maxPages
  -> data/<topic>-<time>.jsonl
       document records: url, finalUrl, fetchedAt, contentHash, title, text, links, ...
       failure records:  url, depth, error
```

Pages below the configured text floor (`minTextChars`) or matching the
verification-interstitial heuristic are written as failure records, so a captcha
or login wall cannot masquerade as a source. The heuristic is intentionally
small; it does not defeat login walls.

The crawl service never imports an HTTP client. It uses only `ctx.web`, so
search/fetch providers remain replaceable, and it never registers a tool. The
tool module owns the model-facing schema and summary.

## Tool registration

Each tool package registers a `ToolDefinition` on `ctx.tools`:

```ts
ctx.tools.register({
  name: 'read',
  description: '...',
  parameters: { /* JSON Schema */ },
  output: { schema, render },
  execute(args, exec) { /* provider call */ },
})
```

`register()` returns the disposer; `ctx.effect()` ties it to the plugin fiber, so
unloading `tool-fs` removes the tool and its prompt section together.

## Where implementation stops

| Layer | Status |
|---|---|
| Package manifests, tsconfig graph, `profiles/cordis.yml` | complete |
| Service keys, `inject` declarations, `Config` schemas | complete |
| Type vocabulary (messages, streams, tools, web, fs, session events) | complete |
| Sessions | in-memory append/derive; app-level JSONL chat history and replay, no service-level persistence/fork |
| Tools | registry + validation + pipeline; `read`, `web_search`, `web_fetch`, `crawl_topic`, `build_timeline`, `calculate_changes` |
| Providers | DeepSeek chat (SSE), DeepSeek native search, HTTP fetch, local fs |
| Crawl | bounded topic crawl, same-site depth 1, rule extraction, JSONL provenance; no robots/retry policy yet |
| Turn loop | one turn at a time, `maxSteps` bound, cooperative `AbortSignal` cancellation, no retry policy |
| CLI | `profiles/cordis.yml` and additive preset loading, full-screen TUI, line REPL fallback, JSONL chat history, and one-shot headless turns |
| Tests (`tests/`) | behavior suites for every layer, offline and credential-free |

When changing a layer, preserve the declared contracts. If a contract must
change, update `docs/architecture.md` and `README.md` in the same change.

## Extension points

- Event extraction and causal-attribution layers above the JSONL crawl asset.
- Per-agent scoped registration (`ctx.agent.ctx`) for subagents and presets.
- Session persistence in the service and fork/resume semantics.
- `profile` / `bundle` patch layers above `profiles/cordis.yml`.
- Tool presentation metadata for UIs.
- Approval and sandbox policy events for filesystem writes and shell access.
- Retry/backoff for model and provider calls.
