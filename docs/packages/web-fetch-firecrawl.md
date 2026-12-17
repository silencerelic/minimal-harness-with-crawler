# @agent-crawler/plugins/providers/web-fetch-firecrawl

Firecrawl `WebFetchProvider` registered on `ctx.web`.

**Role:** Service Provider. **Status:** implemented.

Calls `POST /v2/scrape` with `formats: ['html']`, `onlyMainContent`, `waitFor`,
`maxAge`, and `timeout`. The response maps `data.html` (or `rawHtml`) to an HTML
body, falls back to `data.markdown` as plain text, and reads the final URL and
page status from `data.metadata`. A target page that returned 4xx/5xx stays a
fetch result so `ctx.crawl` records it as a failure; a malformed Firecrawl
response becomes `WEB_FETCH_BAD_RESPONSE`.

Firecrawl publication fields in `data.metadata` survive main-content
extraction as `publishedAt`. The crawl writer uses this when HTML lacks the
field. The fetch tool shows both publication labels when they disagree.

Returning HTML instead of pre-extracted markdown is deliberate: `ctx.crawl`
keeps its own content selection, same-site link following, dedupe, and JSONL
provenance. Firecrawl's `/crawl` endpoint is not used, because it would bypass
that orchestration. Standalone preformatted JSON responses are unwrapped
before applying the body limit, preserving JSON string escapes.

Config: `apiKey` / `apiKeyEnv` (default `FIRECRAWL_API_KEY`), `baseURL`,
`timeoutMs`, `requestTimeoutMs`, `maxBodyChars`, `onlyMainContent` (default `false` so links
survive), `waitForMs`, and `maxAgeMs` (default `0`, always fresh). The API key
is optional: without one the provider sends no authorization header and
Firecrawl applies its anonymous rate limit. Invalid URLs, endpoint settings, or
limits fail at plugin activation.

`timeoutMs` is sent in the Firecrawl request as the scrape deadline.
`requestTimeoutMs` bounds the full HTTP request and response body locally.
It defaults to `timeoutMs + 5_000` and must be at least `timeoutMs`. A caller's
cancellation signal can end the request earlier.

`profiles/cordis.crawl.firecrawl.yml` combines DeepSeek search with this provider alone
(quality-first). The opt-in `crawl.fallback` preset mounts the HTTP provider
too and configures `fetchProviders: [firecrawl, http]`, so a scrape failure
(quota, timeout, network) retries the next provider in order.
