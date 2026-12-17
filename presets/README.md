# Presets

Presets are complete Cordis profiles. They are additive: `pnpm acd` still loads
`profiles/cordis.yml`, and the crawl commands still default to their existing profiles
unless `--preset` is passed.

`index.yml` maps a preset id to a profile file. Existing profiles are referenced
in place (`../profiles/cordis.yml`, `../profiles/cordis.crawl*.yml`); only new configurations live
in this directory. Preset profiles use the same `package.json` `imports` logical
names as the core profiles in `profiles/`, so a plugin can move without editing
any profile.

| Preset | File | Requires |
|---|---|---|
| `chat.deepseek` (default) | `../profiles/cordis.yml` | `DEEPSEEK_API_KEY`, `TAVILY_API_KEY` |
| `chat.fusion` | `../profiles/cordis.fusion.yml` | `DEEPSEEK_API_KEY`, `TAVILY_API_KEY` |
| `chat.serper` | `chat.serper.yml` | `DEEPSEEK_API_KEY`, `SERPER_API_KEY` |
| `crawl.brave` | `../profiles/cordis.crawl.yml` | `BRAVE_SEARCH_API_KEY` |
| `crawl.deepseek` | `../profiles/cordis.crawl.deepseek.yml` | `DEEPSEEK_API_KEY` |
| `crawl.firecrawl` | `../profiles/cordis.crawl.firecrawl.yml` | `DEEPSEEK_API_KEY` |
| `crawl.tavily` | `../profiles/cordis.crawl.tavily.yml` | `TAVILY_API_KEY` |
| `crawl.serper` | `crawl.serper.yml` | `SERPER_API_KEY` |
| `crawl.fusion` | `../profiles/cordis.crawl.fusion.yml` | `TAVILY_API_KEY`, `DEEPSEEK_API_KEY` |
| `crawl.fallback` | `crawl.fallback.yml` | `DEEPSEEK_API_KEY` |

```sh
pnpm acd --list-presets
pnpm acd --preset chat.fusion
pnpm acd crawl --preset crawl.deepseek "黄仁勋"
```

There is no inheritance or patch layer. If a preset needs a different row, copy
the complete profile and edit the row explicitly.

`requires` is informational for `--list-presets`; the actual credential check
still happens in the provider plugin at mount time.
