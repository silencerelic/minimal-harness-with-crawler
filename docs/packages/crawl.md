# @agent-crawler/core/crawl

Bounded concurrent topic crawler registered as `ctx.crawl`.

**Role:** Service Definition + orchestration. **Status:** implemented (M-001).

Turns a topic into rule-generated or request-supplied queries, asks
`ctx.web.search` for seeds, fetches through `ctx.web.fetch`, follows same-site
links up to `maxDepth`, and writes every outcome to `data/*.jsonl`.

Guarantees:

- Global fetch concurrency is capped by `concurrency`.
- Requests to one hostname are serialized and separated by `perHostDelayMs`.
- URLs are canonicalized (fragment + tracking parameters removed) before dedupe.
- A request may set `site` to keep only that host and its subdomains. Generated
  queries gain a `site:<host>` qualifier, excluded search sources are counted in
  `filteredSources`, and a redirect outside the site becomes a failure record
  instead of a document.
- A request may set `maxPages` to override the configured cap for that run.
- A request may supply `queries` (1–8) to replace the rule-generated templates;
  each entry must be non-empty, duplicates are dropped, and the `site:`
  qualifier is added when a query does not already carry one. This lets a model
  expand slang, nicknames, or memes before the crawl starts.
- Limits: `maxPages`, `maxDepth`, `maxLinksPerPage`, `maxTextChars`,
  `minTextChars`, `timeoutMs`.
- Pages whose extracted text is shorter than `minTextChars` (default 200) and
  bot-check/captcha/login interstitials become failure records instead of
  documents. Set `minTextChars: 0` to disable the length gate. The interstitial
  check is a small, explicit heuristic; it does not replace a provider that
  solves login walls.
- Per-URL failures become JSONL failure records instead of aborting the batch.
- Document records carry `url`, `finalUrl`, `fetchedAt`, SHA-256 `contentHash`,
  title, text, links, depth, query, and optional metadata. Seeds discovered by
  fused search also carry `discoveredBy`, the backend ids that returned the
  URL; single-provider seeds and followed links omit it. When `ctx.web` runs an
  ordered fetch fallback chain, records also carry `fetchedBy`, the provider
  that actually served the page.
- Search failures are recorded separately and do not hide partial results.
  With fused search, a failed backend writes one `search-failure` record with
  its `provider` id while the successful backends still supply seeds. A total
  query failure writes one record without `provider`.
- `scripts/crawl-summary.mjs` prints `fetchedBy` and `discoveredBy` for
  documents, and the provider id for partial search failures.

The service is also the entry point for `acd crawl <topic>`, which mounts the
model-free profile `profiles/cordis.crawl.yml` and calls `run()` directly; the model
adapter, session log, and tool registry are not involved.

For inspection, `scripts/crawl-summary.mjs` (`pnpm crawl:view`) prints the
latest dataset with Chinese labels, document previews, host/keyword filters, and
optional failure records. It is read-only and leaves the JSONL untouched.

Reserved for later: robots.txt policy, retry/backoff, resumable task state, and a
separate data-asset service above the JSONL writer.
