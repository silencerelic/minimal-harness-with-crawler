# @agent-crawler/core/web

Service Definition for the web access seam (`ctx.web`): search and fetch
provider registries, execution-time provider selection, and multi-backend
search fusion. Search and fetch share one seam so selection, cancellation, and
structured failures have one owner, while keeping separate request/result types.

**Role:** Service Definition. **Status:** implemented, including fused search
and ordered fetch fallback.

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

For each retained canonical URL, `observations` pairs each provider's
excerpt with its own optional `dateLabel`. This preserves different readings
even when the best-ranked `snippet` changes. Successful fused backends carry
UTC `fetchedAt` values. Tavily supplies `published_date`, Serper supplies
`date`, DeepSeek supplies `page_age`, and Brave can supply `page_age` or
`age`. Relative labels remain relative. These labels do not establish when
a count applied.

Configure `fetchProviders: [a, b]` for ordered fallback after a provider failure.
With `fetchFallbackOnUnusable: true`, an empty or thin page, target 429 or
target 5xx can also advance the chain. If the caller supplies a research
deadline, `fetchFallbackMinRemainingMs` can reserve time by skipping a late
fallback. An invalid URL, cancellation, target 401/403 or detected login or
verification page ends the chain. Results carry `fetchedBy` and
`backends[]` (`ok`, `errorCode`, `error`). If all attempts fail without a
page response the call throws `WEB_FETCH_ALL_FAILED`.

Configuration is validated at activation: `searchProvider` and
`searchProviders` are mutually exclusive, as are `fetchProvider` and
`fetchProviders`; ids are trimmed and deduplicated,
and strategy/k/concurrency/timeout/candidate values must be valid. Because
provider plugins register after the service, the launcher calls `validate()`
after mounting the tree so a configured but unregistered id fails at startup.
Library embedders should call `validate()` after mounting as well.

Runtime selection: `listSearchProviders()` / `listFetchProviders()` report every
registered id with `selected` and `available` flags. `searchSelection()` returns
the active search ids and strategy for diagnostics; `fetchSelection()` returns
the active fetch ids in attempt order. `selectSearchProvider(id)`
selects one backend; `selectSearchProviders(ids)` selects a fused list.
`selectFetchProvider(id)` selects one backend; `selectFetchProviders(ids)`
selects an ordered fallback chain. All switch subsequent calls after checking
that every id is registered and usable (`WEB_PROVIDER_NOT_FOUND` /
`WEB_PROVIDER_UNAVAILABLE`). Switching does not reload plugins and does not
touch in-flight calls.
