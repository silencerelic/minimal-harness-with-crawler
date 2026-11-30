# @agent-crawler/core/web

Service Definition for the web access seam (`ctx.web`): search and fetch
provider registries, execution-time provider selection, and multi-backend
search fusion. Search and fetch share one seam so selection, cancellation, and
structured failures have one owner, while keeping separate request/result types.

**Role:** Service Definition. **Status:** implemented, including fused search.

Single-provider selection: a configured `searchProvider` id wins; otherwise
exactly one usable provider is required; ambiguity and missing providers fail
with distinct structured errors, never a silent fallback. Search results are
truncated to the request's `maxResults` at this boundary.

Fused search: configure `searchProviders: [a, b]` instead of `searchProvider`.
Every id must be registered and usable. An omitted or empty list leaves
single-provider/auto selection unchanged. Each call fans out in parallel, bounded
by `searchConcurrency`, and every backend receives a per-provider timeout
(`searchTimeoutMs`, default 30s) composed with the caller's signal. Sources are
normalized, deduplicated by canonical URL, and ordered with `searchStrategy`
(`rrf` by default, or `merge`). `searchCandidateLimit` (default 10) sets how
many candidates each backend contributes before the final `maxResults` cap.

`WebSearchSource.foundBy` records every backend that returned a URL. A failed
backend does not fail the query while another backend succeeds: the result
carries `backends[]` diagnostics (`ok`, `sourceCount`, `truncated`,
`errorCode`, `error`). If every backend fails, the call throws
`WEB_SEARCH_ALL_FAILED`, or `WEB_SEARCH_NO_RESULTS` when every failure was an
empty result. Caller cancellation is always rethrown; a timeout is reported as
`WEB_SEARCH_TIMEOUT` for that backend.

Configuration is validated at activation: `searchProvider` and
`searchProviders` are mutually exclusive, ids are trimmed and deduplicated,
and strategy/k/concurrency/timeout/candidate values must be valid. Because
provider plugins register after the service, the launcher calls `validate()`
after mounting the tree so a configured but unregistered id fails at startup.
Library embedders should call `validate()` after mounting as well.

Runtime selection: `listSearchProviders()` / `listFetchProviders()` report every
registered id with `selected` and `available` flags. `searchSelection()` returns
the active search ids and strategy for diagnostics. `selectSearchProvider(id)`
selects one backend; `selectSearchProviders(ids)` selects a fused list.
Both switch subsequent calls after checking that every id is registered and
usable (`WEB_PROVIDER_NOT_FOUND` / `WEB_PROVIDER_UNAVAILABLE`). Switching does
not reload plugins and does not touch in-flight calls.
