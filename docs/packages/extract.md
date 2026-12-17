# @agent-crawler/core/extract

Rule-based HTML/text extraction used by `ctx.crawl`.

**Role:** Pure helper. **Status:** implemented (M-001).

`extractPage()` returns a title, normalized text, absolute links, and optional
site name, author, publication time, description, and canonical URL. HTML
processing removes comments, `<head>`, scripts, styles, and non-content tags,
then selects the largest `<article>`, else `<main>`, else the largest
class/id-marked content container (for example `post-content`) that holds at
least 60% of the body text, else the whole body.
Within that region it removes `<nav>`/`<header>`/`<footer>`-style chrome,
class/id/role-marked widgets, and containers whose text is mostly anchor text;
an unclosed noise element loses only its start tag so its text survives.
Block tags become line breaks while inline tags are dropped without splitting
tokens (`main<code>()</code>;` → `main();`). Common named and numeric entities
are decoded, whitespace is normalized, and a text cap is applied. Plain text
keeps its content and uses the first line as the title.

`canonicalizeUrl()` is re-exported from `core/util/url`; it removes fragments,
`utm_*`/click-id parameters, sorts query parameters, and rejects non-HTTP(S)
URLs. `extractLinks()` resolves relative anchors against the page URL and
deduplicates them.

The crawl service and historical web count extraction share
`verificationPageReason()` from `core/extract/verification`. It recognizes
common verification titles and body markers in the first 2,000 characters.

This module makes no network calls and has no Cordis dependency. It is
deliberately rule-based; semantic event extraction and LLM-assisted parsing
belong to a later layer.
