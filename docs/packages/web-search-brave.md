# @agent-crawler/plugins/websearch/brave

Brave Search `WebSearchProvider` registered on `ctx.web`.

**Role:** Service Provider. **Status:** implemented.

Calls `GET /res/v1/web/search` with `q`, `count`, and `safesearch`, sending the
subscription token in `X-Subscription-Token`. Results are mapped from
`web.results` (`description` → `snippet`) and deduped by URL. No model call is
involved, which makes this the seed provider for the model-free crawl profile
(`profiles/cordis.crawl.yml`, `acd crawl <topic>`).

Config: `apiKey` / `apiKeyEnv` (default `BRAVE_SEARCH_API_KEY`), `baseURL`,
`count`, and `safesearch`. A missing credential or an invalid count/safesearch
value fails at plugin activation. HTTP, parse, and empty-result failures carry
stable `WEB_SEARCH_*` codes.

The provider owns only I/O and response mapping; crawl budgets, dedupe, and
JSONL provenance stay in `ctx.crawl`, so swapping it for another search backend
does not change the crawl contract.
