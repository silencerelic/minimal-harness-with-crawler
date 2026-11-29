# @agent-crawler/plugins/providers/web-fetch-http

Anonymous HTTP(S) `WebFetchProvider` for `ctx.web`. Owns transport, redirects,
size caps, and HTML/text classification only.

**Role:** Service Provider. **Status:** implemented.

Follows redirects manually, bounds response bytes and characters, classifies
HTML versus text, and returns non-2xx responses as results. Transport failures
surface as structured errors; only `http`/`https` URLs are accepted.

Reserved for later: retry policy.
