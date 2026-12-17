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
`web_fetch` appends a `[fetch fallback: …; served by …]` note only when an
ordered fetch chain skipped a failed provider. Backend failure detail is
clipped to keep tool output bounded. The tool result is still a normal
`tool/result` session event; no new event type is introduced.

The default chat and Bench profiles enable these output settings.

- `searchDedupeSnippets` defaults to false. A shorter reference can replace
  an exact repeat of the same URL and excerpt in one search batch. Each
  query retains its source URLs, titles and provenance. A changed number,
  date or excerpt is rendered as a separate observation.
- `searchSnippetChars` limits the free text in each excerpt and provider
  summary. Bench uses 600 characters. Search results retain the URL, title,
  provider and date label. When a recognized count appears late in an excerpt,
  the preview can center on that evidence. The structured evidence is extracted
  before previewing.
- `fetchPreviewChars` limits the default page body. Both profiles use 6,000 characters
  and include nearby text for recognized counts when available. Metadata
  and evidence lines appear alongside the body. Call `web_fetch` again with
  `view: "full"` for a larger excerpt. When `fetchChunkChars` is set, the profiles
  cap that excerpt at 12,000 characters and return the next `offset`. Without
  chunking, the provider and `fetchMaxChars` cap the expanded body.
- `reuseObservations` caches matching requests within one turn, including
  concurrent calls. URL query parameters are preserved. Expansions reuse the
  same receipt time, and repeated views and excerpts can refer to earlier calls.
  A changed excerpt or date label remains visible. Use `refresh: true` for a new
  fetch. Failed search backends, network failures and rate-limited pages remain
  retryable. The cache is cleared at turn end.
- `fetchFailureHintAfter` defaults to zero (off). A positive integer sets
  the threshold for consecutive failed or unusable reads per requested hostname
  in a turn. This includes detected login pages, verification pages and page
  shells with HTTP 200. A useful response resets the host counter.

`web_search` records the search receipt time, URL and any provider date
labels alongside the corresponding excerpts. Identical excerpts can share
one text block while retaining both labels. If a later query fails, completed
sections survive and the interruption is marked. An initial failure remains
a tool error. The original query order and result limits still apply.

`web_fetch` records the UTC observation time for
both HTML and text responses in the tool result. This time describes when the
agent received the response. A cached value may be older. The model sees the
same observation time on subsequent steps, including finalization.

For HTML, `fetchExtractHtml: true` also renders the page title, publication date when
available, and readable text from HTML. The shared page extractor removes
scripts and navigation and keeps table cells grouped by row. On multi-article
pages it retains sibling entries and date headings in the main region. Inline
`<time datetime>` values appear alongside their labels when they add detail,
including source offsets. These values can describe publication, updates or
events. The surrounding text determines their meaning. `fetchMaxChars`
caps the extracted body. Text responses retain their decoded body, subject to
the same cap.

## Structured records and images

With chunking enabled, `web_fetch` represents JSON and notebook outputs as
readable records. Notebook references retain cell and output positions.
Long encoded strings are omitted from the text. Malformed or truncated
documents are marked, and available text can still be inspected in chunks.
Dated HTML rows retain their own title, link and date label. Explicit next-page
links are shown alongside the rows.

| Argument | Use |
| --- | --- |
| `offset` | Continue at the position returned with the previous excerpt |
| `focus` | Find a title, identifier or label and return matching records with their paths |
| `image` | Read one numbered image associated with this URL |
| `view: "image"` | Read a known public image URL directly |
| `inspect` | Select scalar fields or calculate an observed minimum, maximum or date-interval count |

Images in HTML, JSON and notebooks are referenced by their source and position.
The tool reads external images through a public HTTP provider. It validates
the format and bounds the payload. A turn admits at most three image results.
The session records the image in the tool result, and a vision-capable adapter
can present it to the model. An inaccessible image yields a status or error.

An inspection uses an RFC 6901 JSON Pointer in `path` and can scope records
with exact `where` matches, such as an account ID. In `fields` mode, the tool
reports missing fields directly. In `maximum` and `minimum` modes, it reports
the observed value, ties and missing numeric values. In `dates` mode,
`metric` identifies the date field and `identity` identifies the stable item ID.
`from` and `through` are inclusive calendar dates. The tool compares dates as
written by the source and reports conflicting dates for the same item. For
dated HTML rows, use `path: "/rows"`, `metric: "/dateLabel"` and an appropriate
identity such as `"/url"`. Each result describes the received records and
marks overall coverage as unverified.

## Historical counts

For recognized Chinese and English as-of count questions, both tools append
`Count evidence` JSON lines to the existing tool result. The original turn
determines when this runs. A query generated during research cannot switch it on.
Each provider excerpt is processed separately, even for a shared URL. For
HTML, the tool also checks visible labels outside the main article, including
profile headers, within the text cap. It can only inspect content supplied
by the provider.

| Field | Meaning |
| --- | --- |
| `kind` | `snapshot` for a cumulative reading |
| `source`, `provider`, `sourceType` | Search source or final page URL, backend and observation type |
| `fetchedAt` | UTC receipt of this response |
| `dateLabel`, `publishedAt` | Search label and explicit publication metadata |
| `updatedAt`, `archivedAt` | Page modification and archive capture metadata, when supplied |
| `subject` | Explicit attribution in the count clause or a top-level JSON `name`, when available |
| `metric`, `value` | Recognized count label and nonnegative safe integer |
| `effectiveAt` | Valid year-first date in an explicit as-of phrase attached to this count on the same line |
| `match` | `same_day`, `other_day` or `unknown` relative to the requested calendar days |
| `evidenceRole` | `source`, `paginated`, `http_error`, `verification` or `archive_index` |
| `dateConfidence` | `explicit` when the source attaches a date to the count, otherwise `unknown` |
| `excerpt` | Short supporting text when a label was extracted from prose |

Missing count and date fields use `unknown`. Optional update and archive
metadata appear when available. Each excerpt or page shows up to eight distinct
records, prioritizing calendar matches and marking omissions. An explicit
date describes the source's claim. A day match
still requires checking the subject, metric, time zone and coverage. For
example, a search label of February 29 beside an undated count leaves
`effectiveAt` unknown. A later report can state a February 29 count explicitly.

The extractor recognizes aggregate labels in Chinese and English, including
event and subscriber counts, and top-level JSON fields such as `answer_count`.
It accepts local attribution such as `甲的回答数` and `Alex's total articles`.
Bare navigation labels, page lengths, nested list items and pagination
metadata remain available in the original results. Detected verification
pages, HTTP errors and archive indexes supply no value.

Records with identifiable subject, metric and source and an exact value can
be passed directly as snapshots to the timeline tools. The `match` annotation
only describes the original question and has no effect on calculations.

### Candidate review

When a turn has one recognized cutoff day, search and fetch share a
`Count review`. Tool results show new or changed groups. Within each canonical source URL,
it groups explicitly attributed counts by reported subject, metric and
effective day. Repeated observations of the same value collapse within
a group. The review includes same-day values, the nearest dated observations
on either side, and undated observations. It flags differing values within
each date group. Each result shows up to six groups and six values per
date, with truncation markers. Unattributed counts and questions with
multiple cutoffs retain their individual evidence lines.

Subject labels are claims from the sources. The model checks identity,
units, cutoff coverage and independent support against the original
material before choosing a candidate. Source URLs identify provenance.
The review resets at turn end, and the evidence and review are recorded
in the tool results.

Fetch results distinguish publication, HTML modification, provider modification
(HTTP Last-Modified or Firecrawl metadata) and archive capture (Memento-Datetime)
when available. Each describes its own source. A count may have a different
effective date. See [timeline tools](timeline.md).
