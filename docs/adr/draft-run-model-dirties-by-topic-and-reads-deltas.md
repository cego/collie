# ADR-draft-run-model-dirties-by-topic-and-reads-deltas: Run model dirties by (Run, topic) and reads append-only journal deltas

## Status

Draft

## Context

In `ADR-draft-a-runs-record-is-read-from-its-hosts-run-model`, the **Run model** tracked one coarse revision counter per Run (`revisions.get(run)`). Any write to a Run—appending one line to `steps.jsonl`, updating `collie_run_activity`, or toggling a control—bumped `revisions.get(run)` and invalidated every cached `HeldRecords` lookup for that Run across both the host and the `door` worker thread: all 15+ unchanged journals, facts, controls, artefacts, narratives, launches, and decisions.

Furthermore, whenever an append-only journal in `collie_run_lines` did receive a new line, `RunRecords.lines` re-fetched every historical row from `seq = 0` (`SELECT line FROM collie_run_lines WHERE run = ? AND journal = ? ORDER BY seq`) and `Journal.readRunJournalWhole` re-decoded the entire journal from line 0. On 20 active Live Runs, those two behaviors alone produced over `11,400` SQLite row reads per 60-second benchmark window.

## Decision

1. **Per-`(Run, topic)` internal dirtying:** `StoreWrites` and `ModelLink.touched` carry an optional `RecordTopic` (`"all"`, `"row"`, `"activity"`, `"facts"`, `"controls"`, `"artefacts"`, `"narratives"`, `"launches"`, `"decisions"`, `"agents"`, or `` `journal:${string}` ``). `RunModel` maintains per-`(run, topic)` revision counters plus a per-Run wildcard revision (bumped on `"all"` writes, task writes, or filesystem invalidations). Each `HeldRecords.kept(sql, topic)` cache compares against `max(wildcardRevision, topicRevision)` instead of the coarse Run revision.
2. **Monotonic external Run revision preserved:** Every write still advances the Run's external monotonic `revisions.get(run)` counter from the shared `ModelLink.counter`, so **Run revision**, **Kept record**, `stamp`, and `stampRecord` keep their exact external contract.
3. **Incremental `seq > lastSeq` journal deltas:** Because `collie_run_lines` is append-only per `(run, journal)` with monotonic `seq`, `RunRecords` retains `{ lastSeq, lines }` for held journals and fetches only `WHERE seq > lastSeq` on topic invalidation, extending the immutable array and letting `Journal.readRunJournalWhole` decode only newly appended suffix lines (preserving exact half-written-tail `corrupt` tally semantics). Any external commit (`PRAGMA data_version` bump), `"all"` reset, or Run eviction from the Live set drops the cursor and falls back to a full read from `seq = 0`.

## Consequences

- Writing to `steps.jsonl` or `collie_run_activity` leaves cached `facts`, `controls`, `artefacts`, `narratives`, `launches`, `decisions`, and all other journals warm (`0` SQL statements) on both host and `door`.
- Appending 1 line to an N-line held journal reads `1` SQLite row and decodes `1` JSON line instead of `N + 1`.
- Adding a new `HeldRecords.kept` consumer requires declaring its `RecordTopic` and emitting that topic from its writer(s); omitting `topic` safely falls back to the coarse per-Run revision.
