# The host works only when asked or told

**Status: proposed** by cego/collie#583.

**Amends:** [ADR-0038](0038-the-host-builds-and-serves-the-board.md) D3 (a build follows any
write); [ADR-draft-the-board-is-a-projection-of-facts-the-host-syncs](draft-the-board-is-a-projection-of-facts-the-host-syncs.md)
D1 and D2 (`collie_cards` holds Live Tasks only) and D4 (the 5-minute backstop stays, as a
syncer); [ADR-draft-a-runs-record-is-read-from-its-hosts-run-model](draft-a-runs-record-is-read-from-its-hosts-run-model.md)
(the Run model holds Live Runs only). **Extends:** [ADR-0040](0040-the-host-is-the-only-writer.md),
from the only writer to one writer connection.

## What was true before

On vm-mk, the live 1.1.0 host over 10 minutes from 2026-12-01 09:39Z used 86.9 % of its main
thread and 122.8 % of a core for the whole process (about 12 % of it garbage collection), with an
RSS of 1.8 GB. Board builds ran back to back: 46 builds in 10 minutes, p50 5.3 s, p90 15.1 s,
max 41 s, together 54 % of wall time. The board showed about 20 cards.

What it was doing, read from 1.1.0:

- Every board build read all 1,093 Runs (`registry.views(null, …)`, concurrency 1) and rebuilt
  the card key of every Task group, including the 977 Runs of the 507 Tasks already folded off
  the board, before its cache could answer.
- The Merge watch built a whole board, with history and no card cache, every 10 s, and polled
  every merge request not in production again every 5 minutes.
- `Store` polled `PRAGMA data_version` every 250 ms. The only other writer was the host's own
  second connection (`checkRecords`, about 2 writes per check), and each such write invalidated
  every Run's kept view, so the next build viewed all 1,093 Runs again.
- The engine swept every 500 ms and viewed every unfinished Run again every 30 s, including 164
  stopped but suspended Runs. The host built the board again on a 5 s tick (to move ages), on
  every Run model change and on every herdr event. Git sync ran every 2 s over every card.
  Each agent was polled every 2 s.
- The host loaded every Run there ever was at start: the Store's cache, the engine's `watched`,
  KeptViews, the Run model, all 215 module generations, and the start-up passes (`recover`,
  `reconcileAnswers`, `resumeLost`) over every Run.
- A folded Task was never forgotten: retention judged only Tasks with a board view, and 428 Runs
  from before November remained.

The host is an RPC server with about 20 live cards. It should answer when it is asked and
publish what changed.

## Decision

**D1. The host works only when asked or told.** It works for a front-door request, or for a
fact that moved: a write through the host, a `wrote` notice, an agent's turn starting or
ending, a herdr agent state change, or an engine write for a Run. The only clocks are the
syncers of an outside world that cannot tell the host (the forge, the 5-minute git and module
backstop, usage, peers, core's reconnection and terminal keeping, a failed report closure),
and one timer for the earliest card `due`.

**D2. A Task is Live or archived.** A **Live Task** is one that is not archived: every Task on
the board, in any section. A Task is **Archived** once it has been Finished for 24 hours and is
not Unseen. That is recorded once, as `archived_at`, and never derived again. A steer to one of
its agents, a resume, a Follow-up, or a new Run on its branch or merge request makes it Live
again, as does a read someone asked for, such as its detail, that finds its merge request reopened;
D9 never polls it, so a reopening nobody reads waits for that read. **History** is the Runs of archived Tasks.

**D3. The working set is the Live Tasks, whoever is viewing.** A client's filter or selection is
applied when the host answers that client, and never changes what the host derives.

**D4. History is read through SQL on request.** It is read through indexes (task, parent,
requester, branch, merge request) and paged. No RPC hands out every Run. History search is FTS5,
written when an artefact is written.

**D5. Retention keeps History one year**, then forgets it.

**D6. The Store, the engine, KeptViews, the Run model and start-up hold only Live Runs.** A
History Run is loaded when something touches it, and a module generation when a Run needs it.

**D7. `collie_cards` holds Live Tasks only.** Archiving a Task deletes its card row; its Runs'
records stay.

**D8. One writer connection.** Every write goes through the host's main connection and names
what it moved. The `data_version` poll and its invalidate-everything path are gone.

**D9. The Merge watch and Git sync read only Live Tasks**, from rows, moved by events and the
5-minute backstop. An archived Task's merge request is never polled.

**D10. Cards are derived incrementally.** A moved fact names the Task or Tasks it touches; only
their cards are derived again, only changed rows are written, and an Upsert is published. A
whole derivation happens only at host start. The 500 ms engine sweep and the 5 s board tick are
gone. A card carries absolute times and its client renders ages.

**D11. A publication is encoded once** and shared by every subscriber, through an outbox bounded
in bytes. The host diffs each board once for every reader, encodes each Snapshot, Upsert, Remove
or Projects once, and the door writes those bytes into each reader's own frame. A reader whose
unread publications pass 4 MiB is sent one fresh Snapshot in their place, and nobody else waits
for it. A `run list` page is encoded once while the Run model's counter, the board build and the
git syncer's rows hold, and requests arriving while it is read share that one encoding. `run show`
reads its branch progress and agents again on every request, since nothing tells the host they moved,
and is encoded again only when what it read differs from the last reply's.

**D12. A card is its face, and its detail is read on demand.** Reports, Check tails and evidence
are read by id and revision. Desktop adopts this as an additive protocol change under ADR-0038
D5 (current plus previous), with no cutover.

**D13. herdr's agent state events replace the per-agent polls.** Only an agent state change
(working, idle, blocked, done, closed) moves that agent's Task's card. Other herdr events move
nothing. The host subscribes again at once when core's stream drops, and backs off, on the core syncer's
clock, only while core cannot be reached; a subscription's snapshot, and a `missed` note, resync what moved meanwhile.
An agent's state wait wakes on core events and changes to its Run. A wait for a Check fence
wakes on changes to the Run. A wait that reads harness files or server state also wakes on a
harness syncer because those sources cannot tell the host what changed.

**D14. Every host clock is accounted for.** A landmine rule, `collie/no-host-clock`, fails lint on
`Schedule.spaced`, `Schedule.fixed`, `Stream.tick`, `setInterval`, `Effect.repeat` with a
schedule, a retry or repeat driven by a delayed Schedule, a sleep in a loop or in an
`Effect.whileLoop`'s body, or a `timeoutOption` in a loop whose duration does not count down, in host code. A syncer module may keep one: a module under
`src/syncers/`, named for the outside world it reads, or `peers.ts`, `ci-job.ts`, `helle.ts` or
`src/forge/`. So may a CLI command, which runs in its caller. A wait on something the host is told
of, such as a control, a Run's write or an agent's state, waits on that event instead.
The engine's cluster keeps its storage and assignment loops on a syncer's clock: they read the
durable messages the engine stored, a durable sleep's due delivery among them, which no event
announces. The host log is written as lines arrive, those logged during a write in the next.

The clocks the syncers keep, as built:

- **core** (`src/syncers/core.ts`): subscribing to core's events again, backed off from 100 ms
  to 30 s while core cannot be reached; starting the Home's chat terminal again after a refused
  start, backed off from 1 s to 5 minutes.
- **peers** (`src/peers.ts`, `src/syncers/peers.ts`): the silence check, every 5 s while a
  control link is open; the 15 s beat; the user directory's 5-minute backstop; a report or
  notice owed to a linked peer, offered again every 5 s until its host answers.
- **reports** (`src/syncers/reports.ts`): closing a reported Run's agents again after a failed
  close, backed off from 1 s to 5 minutes, or at once on a new core roster.
- **the forge, git, workflow modules, usage, outages, harnesses, processes and the host's
  output**, each under `src/syncers/`.

**D15. A History-size gate.** `bench/history-size/` runs a host with 20 Live Tasks and 1,000 or
10,000 History Runs under a pinned workload, and reports host CPU, idle CPU, build
p99, first board, rows read, derivations, cards derived, RSS and wake-ups. No host cost may grow with History,
and an idle host schedules no wake-up but its syncers'. `bench/history-size/gate.ts` turns this into
a gate. It fails when host CPU, rows read, cards derived or first board at 10,000 exceed 1,000's by
more than 10 % plus a small floor, or when either size has a board mismatch or a wake-up in the
quiet window. Derivations are reported but not judged: how often a card is derived again moves
with how the workload's moves coalesce into builds, which a slower or busier machine changes.
Which cards are derived does not, and a card derived for a History Task counts there.
The required Linux CI check runs the same gate as `bun run bench/history-size/gate.ts`.
Run it again with `--plant` to confirm that the gate detects a History-sized board read.

## Consequences

- The design lands as eleven Changes, each measured with the bench against the one before:
  the bench, one writer, archiving, History readers, History search, a Live-only engine,
  syncers over Live Tasks, incremental cards, encode-once publication, face and detail, and
  the clocks. The bench reports from the first; the last turns its numbers into a gate.
- The bench reads the host's costs from counters the host keeps only when
  `COLLIE_COSTS_FILE` names where to keep them (`src/costs.ts`): rows read from SQLite, card
  derivations, the distinct cards derived and timer firings in a file the bench maps and reads at its own cutoffs, and
  board build times written on `SIGUSR2`.
- Not carried from the unmerged `mk/relevant-board-performance`: its eligibility-index engine,
  its protocol cutover, its "Waiting from the past week" relevance and its fallback liveness
  polling. Its relation indexes, encode-once outbox, face and detail, ages as timestamps and
  History-size evidence are carried.
