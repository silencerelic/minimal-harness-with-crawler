# @agent-crawler/core/util

Shared helpers for values and workloads crossing service boundaries: untrusted
guards, URL canonicalization, and bounded concurrency. It owns no service and
registers no plugin.

**Role:** zero-dependency utility. **Status:** implemented.

`isRecord()` narrows `unknown` to a plain object without asserting, so every
parser can validate before reading fields.

`canonicalizeUrl()` removes fragments, `utm_*`/click-id parameters, sorts query
parameters, and rejects non-HTTP(S) URLs. Both crawl deduplication and search
fusion use the same canonical key, so a page returned by several backends is
stored and scored once.

`mapLimit()` runs an async task with a fixed worker pool while preserving input
order. A rejected task rejects the mapping; callers that need partial failure
isolation catch inside the task, as the fused web seam does.
