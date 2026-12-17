# @agent-crawler/app/bench

Harness-Bench runner (`acd-bench`). It exposes the fixed executable contract the
benchmark expects, downloads prompt attachments, runs one agent turn against the
runtime model endpoint, writes a trace, and prints one submission JSON object.

The runner loads a dedicated benchmark profile and adds a task-local `write_file`
tool for benchmark outputs.

## Invocation

```sh
acd-bench \
  --baseurl <model-base-url> \
  --key <temporary-credential> \
  prompt "<complete prompt>"
```

The launcher receives exactly six arguments after the executable name. It does
not accept a model name, script path, or interactive option. The request goes to
`<baseurl>/chat/completions` with `Authorization: Bearer <key>`.
`acd-bench` sends `stream: false` and reads a complete JSON response. The model id
defaults to the `llm-deepseek.config.model` value in
[profiles/cordis.bench.yml](../../profiles/cordis.bench.yml) (`deepseek-flash`).
`ACD_BENCH_MODEL` is an optional test-only override.

The benchmark invokes it as an executable path:

```sh
harness-bench run --data-id <bench@version> -- /agent-crawler-demo/bin/acd-bench.js
```

Run `pnpm build` before using the executable.

The executable inherits the Runner's authenticated `HTTP_PROXY` and
`HTTPS_PROXY` and enables Node's environment-proxy support at startup.
For proxied runs the Bench process installs Undici's `EnvHttpProxyAgent`
for all fetch calls. Its connection pool discards cancelled requests before
opening replacement tunnels, including when research ends during a model call.
`NODE_EXTRA_CA_CERTS` supplies the temporary root CA. If only
`SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` or `CURL_CA_BUNDLE` is set, the launcher
passes the first available bundle to Node. With a proxy configured, the launcher
clears `NO_PROXY` and `no_proxy` for the benchmark process so the platform
model request reaches the proxy during preflight. The launcher checks that Node
loaded certificates from the configured bundle before making network requests.

For intermittent HTTPS failures, set `ACD_BENCH_NETWORK_LOG` to an absolute
file path when invoking `harness-bench run` or resuming it. The Agent appends
JSONL records with hostnames, HTTP method, response status, safe error codes,
and per-process request IDs. A `sent` event for `CONNECT` includes the tunnel
destination as `tunnelHost`. A `connected` event with `protocol: "https:"`
records successful TLS negotiation on the Agent side. A `sent` event for a
model or provider request records that its headers reached the socket.
`TimeoutError` and `AbortError` identify when the Agent cancelled a request.
The records omit URL paths, query strings, headers, and bodies. The Runner
can stop the Agent before it can log a result. For a Runner-to-target TLS
failure, the verification reason must come from the Runner.

## Prompt attachments

Harness-Bench appends each task asset to the prompt as a Markdown link:

```text
<original prompt>
![附件 1](https://.../screenshot.png)
[附件 2](https://.../notes.txt)
```

1. Extracts both `![附件 N](URL)` and `[附件 N](URL)` links.
2. Downloads every asset with a timeout and a 20 MB per-asset cap.
3. Sends `image/*` assets as `ImageBlock` content (`image_url` data URLs).
4. Writes assets to a temporary directory and appends their absolute local paths
   for the `read` tool. The original prompt remains intact before that appendix.
5. Records only attachment labels such as `[附件 1]` in the user trace. Signed
   attachment URLs are also redacted from tool records, answers, and errors.

Downloaded files and the trace live under a `mkdtemp` directory; they are not
written into a profile or into the task workspace.

## Submission

Harness-Bench extracts the submission from a marker block. `acd-bench` writes
exactly one:

```text
<hb_result>{"answer":"final answer","outputs":[],"trace":"/tmp/acd-bench-.../trace.jsonl"}</hb_result>
```

Logs and progress go to stderr, never inside the marker. Harness-Bench extracts
exactly these three fields:

```json
{
  "answer": "final answer",
  "outputs": [],
  "trace": "/tmp/acd-bench-.../trace.jsonl"
}
```

For tasks that require an artifact, `write_file` creates a UTF-8 file at a new
path relative to the startup directory and declares it in `outputs` as
`{"path":"reports/answer.txt","content":"Short file description"}`.
The tool enforces the 100-file and 12 MiB combined raw file limits. Tasks with no
declared artifacts return `[]`.

Success requires a nonblank final text response and exits 0. A model or task
failure puts the error text in the `<hb_result>` `answer` and exits 1. The
trace preserves available session records. If setup fails before the session
records input, the trace contains one `user` record with the redacted task
prompt. The Harness-Bench runner marks a nonzero agent exit as `agent_failed`.
In that case, its platform submission omits the local answer and trace.
Argument errors exit 2 and print usage to stderr.

The `--key` value is replaced with `[redacted]` in answers, trace content, tool
arguments/results, and error messages.

## Trace

`trace` is an absolute `.jsonl` path. Its content is JSONL: one JSON record per
line. Harness-Bench wraps those lines into the JSON array its validator expects.

Harness-Bench validates each record against an exact per-role field whitelist.
Extra fields are rejected as `unknown or duplicate field`, so records must not
carry the other roles' fields:

```jsonl
{"seq":0,"turn":1,"time":1788048000000,"role":"user","content":"prompt text"}
{"seq":1,"turn":1,"time":1788048000040,"role":"assistant","content":""}
{"seq":2,"turn":1,"time":1788048000050,"role":"tool","name":"web_search","arguments":{"queries":["…"]},"result":"search output","end_time":1788048000080}
{"seq":3,"turn":1,"time":1788048000120,"role":"assistant","content":"final answer"}
```

- `user`, `assistant`, `system`: `seq`, `turn`, `time`, `role`, `content`.
  A tool-only assistant message has an empty `content`.
- `tool`: `seq`, `turn`, `time`, `role`, `name`, `arguments`, `result`,
  `end_time`. `arguments` must be a JSON object and `result` non-empty; there is
  no `content` field on tool records.
- `context`: `seq`, `turn`, `time`, `role`, `content`, with an optional `source`.

`time` and `end_time` are Unix milliseconds. `seq` equals the zero-based
line index. Model and tool steps for one task stay in turn 1. The answer
limit is 1 MiB and both the JSONL trace and the equivalent compact array must
fit within 4 MiB.

## Profile and tools

[profiles/cordis.bench.yml](../../profiles/cordis.bench.yml) fuses Tavily and
Serper web search results with RRF. Page retrieval tries Firecrawl first,
with a public HTTP fallback for failures, unusable bodies and transient errors.
`web_fetch` keeps source URLs, dated list rows, pagination links and image
references. Search excerpts have a 600-character preview. Page bodies have
a 6,000-character preview and a 12,000-character expanded excerpt. Count reviews
include new or changed groups. The crawl fetches up to eight
seed pages with two concurrent requests. Firecrawl gets a 10-second scrape
deadline. The Agent allows up to 30 seconds to receive the complete response
through the Runner proxy, within the overall research deadline. A network
fallback from `web_fetch` requires at least three seconds of research time.
The runner uses the platform's `--baseurl` and `--key` for every model call,
enables image input, requests complete JSON, and rejects model redirects.

The Bench profile sets `gatewayRetryDelaysMs: [2000, 5000]`. A model HTTP
502, 503 or 504 can trigger at most two retries per request, subject to the
existing deadline. Completed tools are never replayed. Persistent failures
still produce an error submission. Web tools reuse exact observations within
the turn and report request duration and time remaining. The profile suggests
another source after two consecutive unusable fetches for a hostname. See
[web tools](tool-web.md).

The Bench prompt focuses on the requested facts, subject, units, time boundaries
and output format. It asks the model to check material evidence gaps and
distinguish verified facts from inference. For recognized as-of count questions,
the web plugin adds the parsed calendar dates and a short note about eligible
evidence. The same guidance remains available at deadline finalization.

Search and fetch emit [structured count evidence](tool-web.md#historical-counts)
with source, effective date and separate observation metadata. Attributed
snapshots can be passed to the [timeline tools](timeline.md) to reconcile
counts or identify missing coverage. An undated precise reading can be
reported with a date qualification when the evidence and format support it.

The [model profile settings](llm-deepseek.md) allow optional generation
parameters for research and deadline finalization. The shipped Bench profile
uses the gateway defaults.

When reviewing runs, check each answer against the original prompt and the
tool evidence in its trace. Count missing items, unsupported claims, format
violations and unsolicited details separately. For example, a single-period
amount should use the requested currency and omit adjacent periods. A dated
count needs evidence for that date or a clear qualification. A person's
attendance at an institution alone cannot establish a completed degree.

After 110 seconds, the benchmark stops research tools. A model request already
in progress can finish within a third of the remaining task budget, capped at
10 seconds. If it yields a final answer, the benchmark uses it. Otherwise the
benchmark asks for one final answer based on the evidence in the session.
The final request has no tool definitions. The last permitted model step is
also reserved for that answer when the step limit arrives first. A 165-second
task budget leaves time to write the trace before a 180-second Runner deadline.
Set `ACD_BENCH_RESEARCH_MS` and `ACD_BENCH_TASK_MS` to adapt these budgets
to a different task deadline. Both values are milliseconds and the research
budget must be shorter than the task budget.

Like `pnpm acd`, `acd-bench` loads the task cwd's `.env` first and then falls
back to the repository `.env` for `TAVILY_API_KEY`, `SERPER_API_KEY`, and the
optional `FIRECRAWL_API_KEY`. The existing process environment takes precedence.
Set `ACD_BENCH_LOAD_ENV=0` to disable that load.

The benchmark file tool creates new UTF-8 files. PDF and DOCX attachments are
downloaded without text conversion.
