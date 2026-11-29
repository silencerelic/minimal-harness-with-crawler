# @agent-crawler/plugins/websearch/deepseek

DeepSeek-backed `WebSearchProvider` for `ctx.web`. Contributes to the registry
without owning the service.

**Role:** Service Provider. **Status:** implemented.

Calls the DeepSeek Anthropic-compatible Messages endpoint with the native
`web_search` tool, then normalizes citations and `web_search_tool_result`
blocks into deduped `WebSearchSource[]`. Every request carries a system
directive (`SEARCH_DIRECTIVE`) that requires the model to invoke the search
tool: without it the model may answer from prior knowledge and return no
result blocks, which would be misreported as `WEB_SEARCH_NO_RESULTS`.
Availability tracks the credential; an empty response fails with
`WEB_SEARCH_NO_RESULTS` rather than an empty list.

Reserved for later: retry policy.
