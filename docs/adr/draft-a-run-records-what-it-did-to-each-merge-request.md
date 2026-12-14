# A Run records what it did to each merge request

**Status: accepted.** Builds on
[ADR-draft-a-tasks-merge-requests-are-its-waves-changes](draft-a-tasks-merge-requests-are-its-waves-changes.md)
(its D3: a Run opens at most one merge request, and a Task's merge requests are read from its
Runs' records, with no list of its own),
[ADR-draft-a-runs-own-records-are-rows-in-the-hosts-database](draft-a-runs-own-records-are-rows-in-the-hosts-database.md)
(a Run's journals are rows in `host.db`),
[ADR-0027](0027-one-engine-and-a-hard-cutover.md) (nothing an older build recorded is carried
over), [ADR-0019](0019-a-strategy-not-a-field-name.md) (an input is known by its strategy) and
[ADR-0029](0029-one-host-acts-for-a-run-and-a-workflows-name-decides-nothing.md) (a Workflow's
name decides nothing).

A Task often has many Runs on one merge request. Collie records only two relations between a
Run and a merge request:

- `opened`: the Run's own `merge-request` record names it;
- `targeted`: the Run was given it as its `mr:` target.

Both are wrong in a way a human cannot see:

- `collie run publish --push-only` writes no domain record of the merge request it pushed to.
  The operations audit line it leaves is idempotency, not a fact the reads use.
- A full publish onto an existing merge request writes the Run's `merge-request` record, so
  the Run reads as having opened a merge request that another Run opened.
- So "pushed 40 commits to !609" and "reviewed it and changed nothing" read alike. The oxlint
  Task's eleven Runs, all on one merge request, cannot be told apart.
- A Run's Disposition is on the host, but `taskRuns` does not carry it. The Flow cannot grey
  a superseded Run or say which Run took over. "Take over" exists only as one Workflow's
  follow-up offer, and nothing says it keeps the merge request.

## Decision

**D1. A Run records each push it makes, where the push happens.** The engine's publish is
the one path that both `collie run publish` (through the host) and a Workflow's publish
take. After a successful `git push`, it appends one line to an append-only journal in the
Run's own records. The line holds:

- the **MR id** of the branch's merge request, or none when the branch has no merge request
  yet;
- the branch;
- the pushed head;
- the time;
- whether this publish opened the merge request.

A push-only publish writes the line too. **A publish onto an existing merge request is a
push, not an open**: its line says it did not open the merge request, whatever the Run's
`merge-request` record says. A failed push writes nothing. The Task keeps no list.

A line that names a merge request also records the Run on it as a `push` row in
`collie_run_mrs`, the host's one index of Runs and merge requests, in the same transaction
as the line. Which Runs pushed to which merge request is read from that index. Each line
that decodes and names a merge request is also a row of `collie_run_mr_pushes` (its head,
its time, its merge request and whether it opened it), and each Run's latest line that
decodes is its one row of `collie_run_push_latest`, so a push to no merge request replaces
that row rather than adding history. A Task's pushes are read from those two tables in one
query, never by replaying journals or walking branch-only pushes; a line that does not
decode is kept in the journal but not projected, so it never hides an earlier push.

**D2. What a Run did to a merge request is read, not stored.** For each merge request a
Run's records name, it is one of:

- `opened`: the index records the Run's push to it and a journal line says this Run's
  publish opened it;
- `pushed`: the index records the Run's push to it and none of its journal lines say it
  opened it; the read carries their heads, oldest first;
- `none`: the Run was given it and its journal names no push to it;
- `not-recorded`: the Run was admitted before its host began keeping the journal, and it
  has no line in it.

`not-recorded` is decided by admission time. The host records once when it began keeping
the journal. A Run admitted before that, with no journal line, reads `not-recorded`
wherever it would otherwise read `none` or `targeted`, because Collie cannot know that it
pushed nothing. A Run admitted before the journal that has since pushed reads from its
lines like any other.

Today's rule, "the Run's `merge-request` record means opened", holds only for a Run with no
journal lines. Nothing is backfilled (ADR-0027): an older Run's pushes stay unknown rather
than guessed from git or the forge.

**D3. The new words travel in new optional fields.** `ChangeRunView.relation` keeps
`opened | targeted` with today's meaning and is not widened, and it stays required. Desktop's
types are generated in Rust, which refuses an enum variant it does not know, so a new literal
in `relation` would make every older Desktop fail to decode `taskChanges`; and an older
Desktop shows either value as fact, so no Run is given one it did not earn.

- `TaskChangeView.runs` keeps exactly today's rows: each Run whose own `merge-request`
  record names the merge request (`opened`) or that was given it as its target
  (`targeted`). Each row gains optional `did` (`opened | pushed | none | not-recorded`,
  per D2) and optional `heads` (each pushed head with its time, oldest first).
- A Run that only pushed to the merge request, with neither record, has no truthful
  `relation`. It goes in a new optional list on the merge request, `pushers`, found for all
  of the Task's Runs in one query on `collie_run_mrs`: each entry
  the Run's installation, id and Workflow, with its `did` (`pushed`, or `opened` where its
  own publish opened it, per D2) and its `heads`. A Run is in `runs` or in `pushers`,
  never both.
- `taskChanges` lists a merge request that Runs only pushed to, with an empty `runs`. An
  older Desktop shows it with no Run beside it, which is true for what it can read.

`TaskView` stays at protocol 5.

**D4. `taskRuns` carries each Run's latest Disposition and the reverse, "takes over
from".** `TaskRunView` gains:

- optional `disposition`: the Run's latest Disposition line (kind, ref, at, by, note) and,
  for `superseded`, the successor Run it names, with that Run's Machine when it is remote;
- optional `takesOverFrom`: the Runs of this Task whose latest `superseded` line names
  this Run.

Both are read from the Disposition records of all of the Task's Runs, whatever page a Run
is on, so a Run folded onto an older page still shows its successor and its predecessor.
Each Run's latest line that decodes is kept in `collie_run_disposition_latest` as it is
appended, and the Task's are read from there in one query: a line that does not decode
leaves the earlier one standing. A held Run's latest Disposition is kept decoded in the
host's memory until a line is appended to it, so reading a warm Run asks host.db nothing.

**D5. Take over is a follow-up that hands over the Run's own directory, followed by
`superseded` naming the new Run.**

- The host marks such an offer with `takesOver` on `BoardOffer`. It is decided by the
  offer's own declaration: an `inputs` entry bound to the `run-dir` source, which hands
  the new Run the offering Run's directory (implement's `follow-up` binds
  `recovery: "run-dir"`). It is never decided by a Workflow's name (ADR-0029).
  Desktop shows "Take over in a new Run…" only for an offer so marked.
- Desktop confirms once and makes the two existing calls: it starts the offer, then records
  `superseded` on the old Run through `dispose`, naming the new Run. If the second call
  fails, Desktop says so, and "Mark superseded by…" stays available.
- An agent takes the same two steps (Invariant 1):
  `collie run action <old-run> <offer-id> --input <name>=<value>`, with the inputs the offer
  asks for, then `collie run disposition <old-run> --as superseded --ref <new-run>`.
- A recovery follow-up works on its parent's branch. Its publish finds the existing merge
  request and records a push on the same MR id (D1), so taking over never opens a second
  merge request for the same work.
- Marking a Run superseded, by Take over or by "Mark superseded by…", stays a human's
  choice, which an agent may take when asked. Collie never supersedes a Run by itself.
  `dispose`'s validation is unchanged: it refuses a line naming its own Run and verifies a
  remote successor.

**D6. Out of this decision:**

- withdrawing or correcting a `superseded` line; Dispositions stay append-only with their
  three kinds;
- "owed by Run X now" on a merge request; the successor links already show the chain;
- counting pushers in the merge watch, **Landed**, an Oversight family or which Task a new
  Run joins. `familyMrsOf` and `onMergeRequest` skip `push` rows as they skip what a goal
  names, so a Run that only pushed joins no family and draws no Run into its Task. Who
  carries a merge request, and so what a Task owes, is read as before.

## Considered options

- **Widen `relation` with `pushed` and `not-recorded`.** One field, but every Desktop
  older than the host refuses the frame. Rejected for optional fields (D3).
- **A list of the Runs that pushed, kept on the Task or the merge request.** It duplicates
  what each Run's journal says and drifts from it. Rejected by the earlier ADR's D3.
- **Read who pushed from the journal alone.** It needs no index row, but it is a second
  relation between Runs and merge requests that no reader of `collie_run_mrs` sees.
  Rejected; the index says who, the journal says what and when.
- **Read pushes from git or the forge.** The forge's commits do not say which Run pushed
  them, and a rebased branch loses them. Rejected; the push is recorded where it happens.
- **Backfill older Runs from their audit lines.** The audit records the operation's request,
  not the merge request or the head it reached. Rejected for `not-recorded` (ADR-0027).
- **Infer `superseded` when a later Run pushes to the same merge request.** A reviewer and
  a builder often share one. Rejected; it stays a human's record.

## Consequences

- The Flow and Overview can say "opened !609", "pushed to !609 · 3 heads", "no change" or
  "pushes not recorded" per Run, and grey a superseded Run beside its own status.
- A full publish onto an existing merge request reads as `pushed` in `did`. Its
  `relation` still reads `opened` for older readers, since that is today's meaning of the
  `merge-request` record.
- Older Desktops keep decoding `taskChanges`, `taskRuns` and the board and ignore the new
  fields.
