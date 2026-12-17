# @agent-crawler/plugins/websearch/tavily

Tavily-backed `WebSearchProvider` for `ctx.web`. Contributes to the registry
without owning the service.

**Role:** Service Provider. **Status:** implemented.

Calls `POST /search` with `Authorization: Bearer <key>`, `search_depth`, and
`max_results`, then maps ranked `results[].{url,title,content}` to deduped
`WebSearchSource[]` (`content` becomes `snippet`). `searchDepth` defaults to
`advanced` (2 credits); `basic`, `fast`, and `ultra-fast` cost 1 credit.
`maxResults` defaults to 10 and is clamped to Tavily's 20-result ceiling.

Config: `apiKey` / `apiKeyEnv` (default `TAVILY_API_KEY`), `baseURL`,
`searchDepth`, and `maxResults`. A missing credential, invalid URL, unknown
depth, or out-of-range result bound fails at plugin activation. An empty result
set fails with `WEB_SEARCH_NO_RESULTS`; transport, HTTP, and parse failures use
the same stable codes as the other search providers.

Keyless Tavily access is not used: the provider requires a key so a missing
credential fails loud instead of silently dropping to a shared rate limit.

`profiles/cordis.yml` selects this provider for the default chat profile, and
`profiles/cordis.crawl.tavily.yml` combines it with the Firecrawl fetch provider.
