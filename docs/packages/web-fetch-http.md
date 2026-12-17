# @agent-crawler/plugins/providers/web-fetch-http

Anonymous HTTP(S) `WebFetchProvider` for `ctx.web`. Owns transport, redirects,
size caps, and classification of HTML, text and requested images.

**Role:** Service Provider. **Status:** implemented.

Follows redirects manually, bounds response bytes and characters, classifies
HTML versus text, and returns non-2xx responses as results. Transport failures
surface as structured errors; only `http`/`https` URLs are accepted.

The provider does not retry internally. `ctx.web` can place it after another
provider in `fetchProviders` as an ordered fallback. The opt-in
`crawl.fallback` preset mounts Firecrawl and HTTP with
`fetchProviders: [firecrawl, http]` so a failed Firecrawl scrape can advance
to HTTP. The default chat and Bench profiles also configure this chain.

With `publicOnly: true` the provider checks the destination on every hop and
enables explicit image reads. Direct connections validate their DNS results
at connection time. A configured environment proxy routes the request and
must enforce its own destination policy. Image reads are anonymous and
limited to supported PNG, JPEG, WebP and GIF payloads of up to 1.5 MB.
