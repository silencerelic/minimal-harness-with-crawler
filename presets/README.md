# Presets

Presets are complete Cordis profiles. They are additive: `pnpm acd` still loads
`cordis.yml`, and the crawl commands still default to their existing profiles
unless `--preset` is passed.

`index.yml` maps a preset id to a profile file. Existing profiles are referenced
in place (`../cordis.yml`, `../cordis.crawl*.yml`); only new configurations live
in this directory. A preset file resolves its plugin paths relative to its own
directory, so files here use `../lib/...`.

| Preset | File | Requires |
|---|---|---|
| `chat.deepseek` (default) | `../cordis.yml` | `DEEPSEEK_API_KEY`, `TAVILY_API_KEY` |
| `chat.seed` | `chat.seed.yml` | `ARK_API_KEY`, `DEEPSEEK_API_KEY` |
| `chat.fusion` | `../cordis.fusion.yml` | `DEEPSEEK_API_KEY`, `TAVILY_API_KEY` |
| `crawl.brave` | `../cordis.crawl.yml` | `BRAVE_SEARCH_API_KEY` |
| `crawl.deepseek` | `../cordis.crawl.deepseek.yml` | `DEEPSEEK_API_KEY` |
| `crawl.firecrawl` | `../cordis.crawl.firecrawl.yml` | `DEEPSEEK_API_KEY` |
| `crawl.tavily` | `../cordis.crawl.tavily.yml` | `TAVILY_API_KEY` |
| `crawl.fusion` | `../cordis.crawl.fusion.yml` | `TAVILY_API_KEY`, `DEEPSEEK_API_KEY` |

```sh
pnpm acd --list-presets
pnpm acd --preset chat.seed
pnpm acd crawl --preset crawl.deepseek "黄仁勋"
```

There is no inheritance or patch layer. If a preset needs a different row, copy
the complete profile and edit the row explicitly.

`requires` is informational for `--list-presets`; the actual credential check
still happens in the provider plugin at mount time. `chat.seed.yml` requires a
real Ark model or endpoint id. Replace the placeholder `doubao-seed-1-6-250615`
with the value from your Ark console.
