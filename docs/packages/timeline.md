# Timeline tools

The full profiles mount `#core/timeline` and `#plugin/tool-timeline`.
The plugin switches `build` and `calculate` default to true. Both tools are
optional. Both accept original records and return results through normal
session tool events.

`build_timeline` groups one subject and metric (including unit) per call.
Supply a source reference for every record. Repeated change IDs describe
one event. Conflicting values or incompatible dates block a calculation
when any report could place the event in its interval. Conflicts outside the
interval remain visible in the timeline.
Metadata fields `fetchedAt`, `publishedAt`, `updatedAt`, `archivedAt` and
`timeSource` preserve provenance. Missing event or effective dates stay
unknown. Year and month precision give ranges for events and cannot anchor totals.

Attributed `Count evidence` snapshots from search and fetch use the same
record fields. The timeline preserves their source, provider, observation
type, excerpt and date metadata. `dateConfidence: explicit` describes a
stated effective or event date. An undated record stays `unknown` even when
publication, retrieval or archive dates are present.

`build_timeline` also returns a `timelineRef`. Pass that reference and
`target` to `calculate_changes` in the same turn to reuse the original
records and provenance. The reference resolves through the session tool log.

`calculate_changes` also accepts records directly with a target.

```json
{
  "subject": "Library", "metric": "books", "zone": "+08:00",
  "target": "2024-02-29",
  "records": [
    {"kind":"snapshot","effectiveAt":"2024-03-01","value":98,"source":"inventory"},
    {"kind":"change","id":"return-7","eventAt":"2024-03-01","value":-2,"source":"ledger"},
    {"kind":"coverage","from":"2024-02-29","through":"2024-03-01","source":"ledger"}
  ]
}
```

The earlier total is 100 if the ledger includes all additions, removals
and corrections. Coverage is a caller assertion that the supplied changes
are complete over (from, through]. The service cannot verify sources or
pagination. Adding a top-level `from` requests net change in (from, target].
Calendar boundaries and dated balances use local day end with a fixed UTC
offset (default Z). Use explicit zoned instants across daylight saving changes.
Output times are UTC. The service accepts up to `maxRecords` (default 200).

Direct observations and complete forward and backward paths must agree.
Incomplete paths expose observed changes separately. When unresolved,
`missingEvidence` identifies a target snapshot, gaps for the nearest baselines,
or event IDs to check with existing search and fetch tools. No network calls
are triggered automatically.
