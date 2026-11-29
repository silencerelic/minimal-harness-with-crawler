# @agent-crawler/plugins/tools/web

Model-facing `web_search` and `web_fetch` tools over `ctx.web`. Owns schemas,
validation, bounds, prompt guidance, and output rendering; never a concrete
provider.

**Role:** Consumer of the web seam. **Status:** implemented.

Both tools register schemas, validate arguments, format results as citable
sources or page text with a truncation marker, and register prompt sections
(orders 110 and 120). Registrations dispose with the plugin fiber.

Reserved for later: timeout budgets and per-step availability checks.
