# @agent-crawler/app

Launcher (`acd`). It resolves the config path, mounts the Cordis tree, then
starts an interactive conversation, drives one agent turn, or runs a model-free
topic crawl.

**Role:** application boot. **Status:** implemented.

The launcher is split by responsibility: `args.ts` owns the command-line
contract, `mount.ts` resolves and activates profile rows, `conversation.ts` owns
the session, agent, turn, cancellation, reset, and history replay state,
`history.ts` persists chat JSONL files, `presets.ts` resolves optional preset ids
to complete profile files, `repl.ts` is the line-oriented UI, `tui/` is the
full-screen UI, `transcript.ts` renders committed events and crawl results, and
`index.ts` wires the run mode.

Repository profiles reference plugins by their `package.json` `imports` logical
name (for example `#plugin/web-search-tavily`), so moving an implementation only
changes the mapped target, not the profile, and renaming the package does not
break profiles. Relative, absolute, and bare package specifiers remain supported
for external profiles and third-party plugins. `mountTree()` also accepts row-id
config overrides for runtime credentials; `acd-bench` uses this instead of
writing a key into a profile file.

`tui/state.ts` is a pure projection from session events to transcript entries and
input state. `tui/render.ts` is a pure ANSI frame renderer with terminal-width
aware wrapping (CJK counts as two cells), sanitization of untrusted tool text,
scrolling, and a plain-color switch. `tui/index.ts` owns raw mode, the alternate
screen, resize handling, key mapping, and the short Q-bounce animation. Both
layers are testable without a TTY; injected streams drive the integration tests.

Argument parsing accepts `--config`, `--preset`, `--list-presets`, `--prompt`,
`--image`, `--plain`, positional text, the `crawl` subcommand, `--site`,
`--max-pages`, and `--help`. `--image` attaches one local PNG/JPEG/WebP/GIF to a
one-shot prompt; `image.ts` validates the magic bytes and the 10 MB limit, then
converts the file to an `ImageBlock`. `--image` requires prompt text and cannot
be combined with `crawl` or interactive mode. The full-screen TUI also accepts
dropped image paths (a terminal paste) and `/image <path>`; it shows
pending attachments as chips above the input, removes the last one on Backspace
when the input is empty, and sends them with the next prompt. The image is part
of the recorded user message and appears as `[图片: 文件名]` in transcripts. The
selected model provider must opt in with `images: true` and use a vision-capable
model.
`--preset` and `--config` are mutually exclusive; without `--preset` the existing
default paths and behavior are unchanged. `--list-presets` prints
`presets/index.yml` entries and exits before mounting a Context. Presets are
complete profiles; there is no inheritance or patch layer. Agent mode defaults to
`profiles/cordis.yml`; `acd crawl <topic>` defaults to `profiles/cordis.crawl.yml` (Brave search)
and calls `ctx.crawl.run()` directly, without a model adapter, session, or agent
loop. `--config profiles/cordis.crawl.deepseek.yml` swaps in DeepSeek web search for
deployments that have only `DEEPSEEK_API_KEY`; search still consumes DeepSeek
quota.

Running `acd` with no task text selects a UI. It uses the full-screen TUI when
stdin and stdout are TTYs, unless `--plain` or `ACD_PLAIN=1` is set; redirected
input, pipes, and CI get the line REPL. Both sit on `ConversationController`:
each non-command line becomes a durable `user/message`, a turn runs on the same
session, and `/clear` replaces the session and agent. Sessions remain in memory,
so the displayed session id is not replayable after exit.

The TUI sends on Enter, scrolls the current chat with Up/Down or PgUp/PgDn, and
browses input history with Ctrl+Up/Ctrl+Down. It exits with `/exit`, Ctrl+D, or
Ctrl+C on an empty input. It uses the alternate screen and raw mode, restores the
terminal on exit or signal, and re-renders on resize. Input is single-line.

Both UIs expose `/provider`, `/provider search <id>[,<id>...]`, and
`/provider fetch <id>[,<id>...]` through `src/app/providers.ts`. A comma-separated
search list switches `ctx.web` into fused mode for subsequent calls; a
comma-separated fetch list switches it into an ordered fallback chain. The command lists
the mounted providers and switches at runtime; no plugin tree is reloaded and
unavailable or duplicate provider ids are rejected with a structured error.

The renderer can suppress its painted cursor and `tui/index.ts` then positions
the real terminal cursor at the input cell (`inputCursorPosition()`). This is
what makes IME composition/preedit visible in place: the terminal draws pinyin
at the hardware cursor, and the committed characters arrive as normal keypress
events. Chat scrolling remains available while a turn is running.

`HistoryStore` appends every committed session event to
`data/acd爬取对话历史/<timestamp>-<session>-<random>.jsonl`. The first line is an
`acd/history` header; every following line is a validated `SessionEvent`.
`/history` lists non-empty files newest first, using the first user message as
the title. Selecting one reads and validates the file, calls
`ConversationController.restore(events)` to replay events into a fresh session,
and keeps appending future events to the same file. History writes are suspended
around replay so old events are not duplicated. Malformed files fail with
`HISTORY_INVALID_FILE` when opened and are skipped by the list.

While a turn is active, Ctrl+C or Esc aborts an `AbortController` instead of
closing the input. The signal reaches `ctx.agentLoop.runTurn()`, which forwards
it to `ctx.llm.stream()` and `ctx.tools.execute()`, so the model request, search,
fetch, and crawl stop cooperatively. The UI shows `本轮已取消`, keeps the
session, and returns to the prompt. A tool batch that was already committed is
still closed with one result per call, keeping the log valid for the next
request. Cancellation does not undo provider billing or interrupt synchronous
work that has no signal check.

`--prompt`, `--site`, and `--max-pages` cannot be mixed across modes: `--prompt`
is rejected in crawl mode, while the two crawl flags require the `crawl`
subcommand. `--site` accepts a host, `www.` prefix, or HTTP(S) URL; the service
normalizes it and also keeps subdomains. `--max-pages` overrides the configured
document cap for that run (1–500).

Config errors fail before any plugin loads. After mounting, a profile that lacks
the services the selected mode needs fails with `CLI_MISSING_SERVICE` instead of
a downstream `undefined` access.

`bench.ts` / `bin/acd-bench.js` is the separate Harness-Bench entry. It accepts
the fixed `--baseurl` / `--key` / `prompt` contract, downloads prompt attachment
links, mounts `profiles/cordis.yml` with a runtime model override, writes a
trace, and prints one submission JSON object. See
[bench.md](bench.md) for the prompt, submission, and trace contracts.

Reserved for later: profile/patch layers and readiness.
