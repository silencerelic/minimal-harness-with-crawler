# @agent-crawler/core/web

Service Definition for the web access seam (`ctx.web`): search and fetch
provider registries plus execution-time provider selection. Search and fetch
share one seam so selection, cancellation, and structured failures have one
owner, while keeping separate request/result types.

**Role:** Service Definition. **Status:** implemented.

Selection rules: a configured provider id wins; otherwise exactly one usable
provider is required; ambiguity and missing providers fail with distinct
structured errors, never a silent fallback. Search results are truncated to the
configured `maxResults` at this boundary.

Runtime selection: `listSearchProviders()` / `listFetchProviders()` report every
registered id with `selected` and `available` flags. `selectSearchProvider(id)`
and `selectFetchProvider(id)` switch the active provider for subsequent calls
after checking that it is registered and usable
(`WEB_PROVIDER_NOT_FOUND` / `WEB_PROVIDER_UNAVAILABLE`). Switching does not
reload plugins and does not touch in-flight calls.
