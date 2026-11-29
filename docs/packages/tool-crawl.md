# @agent-crawler/plugins/tools/crawl

Model-facing `crawl_topic` tool over `ctx.crawl`.

**Role:** Service Consumer. **Status:** implemented (M-001).

Registers one tool and one prompt section through `ctx.effect()`, so unloading
the plugin removes both together. The tool schema accepts a non-empty `topic`
and optional `queries` (1–8), and rejects unknown arguments. Execution delegates
the crawl budget, concurrency, dedupe, extraction, and JSONL writing to
`ctx.crawl`.

`queries` is the model's escape hatch for slang, nicknames, and memes: the model
can pass the canonical name and source wording instead of the literal surface
phrase. When omitted, `ctx.crawl` generates queries from its rule templates, so
the model-free `acd crawl` path is unchanged.

The tool result is deliberately small: page count, dataset path, queries,
failure count, and up to `summarySources` source links. The model can inspect
the JSONL asset with the `read` tool instead of receiving tens of pages in one
tool response.

Reserved for later: per-request page/depth overrides, event extraction, and
report generation tools.
