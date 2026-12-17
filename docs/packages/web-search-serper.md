# #plugin/web-search-serper

Serper provides Google web search results through `ctx.web`. It sends
`POST /search` with an `X-API-KEY` header and a JSON body containing `q` and
`num`. The response's `organic` results supply URLs, titles, and snippets.
The provider keeps rank order, deduplicates canonical HTTP(S) URLs, and caps
the returned sources to the requested number.

| Config | Default | Purpose |
|---|---|---|
| `id` | `serper` | Provider id selected by `ctx.web` |
| `apiKeyEnv` | `SERPER_API_KEY` | Environment variable loaded by `pnpm acd` from the project `.env` |
| `apiKey` | | Optional literal credential that takes precedence |
| `baseURL` | `https://google.serper.dev` | API base URL, with `/search` appended |
| `maxResults` | `10` | Default result count, from 1 to 100. An explicit request count takes precedence, capped at 100 |

Missing credentials and invalid settings fail during activation. HTTP
failures include the status code. An empty set of usable organic results
raises `WEB_SEARCH_NO_RESULTS`.

Select `chat.serper` for DeepSeek chat with Serper search and HTTP fetching.
Select `crawl.serper` for model-free crawling with the same search and fetch providers.
