# ADR-draft-host-database-is-forward-only-and-relational: host.db is forward-only past migration 45 and stores relational rows apart from cold blobs

## Status

Draft

## Context

When Collie first moved Run records from per-Run `.jsonl` files into SQLite (`migration 33`), it retained `collie host rollback` so operators could downgrade back to file-based builds. To keep rollback simple, `collie_run_lines` copied every legacy `.jsonl` file 1:1 into a single `WITHOUT ROWID` B-tree (`PRIMARY KEY (run, journal, seq)`) alongside generated JSON columns (`kind`, `key`, `brief STORED`).

On a real long-running host (`1.3 GB` `host.db`), `collie_run_lines` alone grew to `897.7 MB` (70% of the database):

- `steering/cards.jsonl` averaged 19.6 KB per row (up to 388 KB), `reviews.jsonl` averaged 48.7 KB, `operations.jsonl` occupied 136 MB, and `evidence/steering/verifications.jsonl` occupied 117 MB plus 35.7 MB of duplicated `brief STORED` text in the same leaf pages.
- `WITHOUT ROWID` tables store entire payloads inside the primary B-tree, causing ~260 MB of overflow-page bloat and pulling huge cold blobs into SQLite's page cache whenever hot metadata or verification briefs are read.
- Supporting downgrade back to legacy `.jsonl` files past migration 45 prevents splitting cold blobs, adding materialized projections, and promoting hot JSON fields to typed indexed columns without carrying dual-read/dual-write complexity across releases.

## Decision

1. **Retire `collie host rollback` beyond migration 45:** `host.db` migrations from `46` onward are strictly forward-only. `LAST_KNOWN_MIGRATION_ID` remains `45` in `src/records-import.ts`, so `collie host rollback` continues to refuse any upgraded database cleanly with `LaterMigration` without mutating state.
2. **Rebuild `collie_run_lines` as a normal `ROWID` table (`migration 46`):** Replace the `WITHOUT ROWID` table and its SQLite generated JSON columns (`kind`, `key`, `brief STORED`) with a standard `ROWID` table (`id INTEGER PRIMARY KEY`, `UNIQUE (run, journal, seq)`) whose `kind` and `key` columns are populated explicitly at write time.
3. **Split cold payloads into `collie_run_blobs`:** Store large cold payloads—`steering/cards.jsonl`, `operations.jsonl`, `reviews.jsonl`, and non-empty `tail` fields from `evidence/steering/verifications.jsonl`—in a dedicated normal `ROWID` table `collie_run_blobs (id INTEGER PRIMARY KEY, run, journal, seq, body, UNIQUE (run, journal, seq))`. `RunRecords.briefsOf` reads only narrow `collie_run_lines` rows (joining `collie_run_blobs` only on failed checks that carry a failure tail), while `lines` / `linesOf` / `lastOf` transparently reconstruct full lines when needed.
4. **Reclaim space on cutover:** After migration `46` completes on an upgraded database with migrated rows, enable `PRAGMA auto_vacuum = INCREMENTAL`, run a one-time `VACUUM`, and log the duration and bytes reclaimed.

## Consequences

- `collie_run_lines` stays compact and page-cache friendly; `brief STORED` duplication and `WITHOUT ROWID` overflow bloat are eliminated.
- Subsequent relational migrations (materialized hot journal projections, typed columns, dedicated token ledger) can evolve `host.db` cleanly without preserving legacy `.jsonl` rollback paths.
- Operators cannot downgrade a host past migration 45 back to pre-SQLite builds via `collie host rollback`.
