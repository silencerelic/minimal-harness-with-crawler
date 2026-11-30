# @agent-crawler/plugins/tools/web

Model-facing `web_search` and `web_fetch` tools over `ctx.web`. Owns schemas,
validation, bounds, prompt guidance, and output rendering; never a concrete
provider.

**Role:** Consumer of the web seam. **Status:** implemented.

Both tools register schemas, validate arguments, format results as citable
sources or page text with a truncation marker, and register prompt sections
(orders 110 and 120). Registrations dispose with the plugin fiber.

`web_search` also renders fused-search diagnostics: a source returned by more
than one backend gets a `via a + b` line, and a partially failed query appends
one `(partial: …)` note naming each failed backend with its stable error code.
Backend failure detail is clipped to keep tool output bounded. The tool result
is still a normal `tool/result` session event; no new event type is introduced.
