# Internals

This is the contributor's page: how Collie is put together, why, and how to work on it.
For the vocabulary, see [`CONTEXT.md`](../CONTEXT.md); for the file map, see
[`src/README.md`](../src/README.md).

## One program, two front doors

Collie is one Effect v4 program. Desktop and the `collie` CLI are thin adapters
over the same services, schemas and layers, so every interactive capability is also
available programmatically without a second implementation
([ADR-0003](adr/0003-collie-is-one-effect-program.md)). A capability that exists in only
one front door is a defect, not a design.

The shared middle is `operations.ts` (workspace resolution and run mutations),
`lifecycle.ts` (what a front door asks the host), `host.ts` (the host and its RPC) and
`engine.ts` (the workflow engine: the registry, recovery, and the SDK a module is served).
`collie.ts` and `commands/` are the CLI adapter; Desktop reaches the host through its
bridge. `herdr.ts` is the terminal adapter to herdr-core.

## The host and the run directory

Work runs in one background **host** per state directory
([ADR-0015](adr/0015-one-local-host-owns-a-state-directory.md)): `collie host --dir
<state>`, started by the first client that needs it and owned under `host.lock`. The CLI,
the board and chat reach it over Effect RPC on `host.sock`, so a Run survives the picker
closing, the board closing and the terminal being detached, and a client of another build
is told to run `collie host restart` rather than served. That command
is the same stop a newer client uses followed by an ordinary start, so what the
old host was running is the new one's startup recovery and nothing else. A host stops by itself once its lock is
gone with the state directory it was in — there is nothing left for it to serve, even if its
socket makes the directory again — or once the process named in `COLLIE_HOST_WATCH_PID`,
where one is, has exited.

A stopped host gives its running steps a grace (`COLLIE_HOST_STOP_GRACE`, five seconds) and
then exits whatever is left, letting go of its lock: upstream's shutdown waits on each
step, and one that never yields kept an old host past every client that tried to replace
it. The grace bounds every end of a host: a stop signal, its lock or state directory gone,
or the process named in `COLLIE_HOST_WATCH_PID` exited. `host.log` names which it was. A
check the host is running is ended first, not waited for: its processes get SIGTERM at once
and SIGKILL in the grace's last fifth, and `host.log` names each one. A look at `/proc` for
a check's marked processes can take seconds on a loaded machine, so the host waits past its
grace for that SIGKILL and the last look after it, at most three seconds (`KILL_CEILING`),
before the lock goes. Three seconds holds one slow look and keeps the exit, with its log
flush, inside the five seconds a client gives a stopping host before it kills it. Its step does not complete
and nothing is recorded for it, so the next host runs it once more.

The one exception is a replacement by a build at least as new as the host's. A newer build
hands over whatever installation it is from; at the host's own build, only a client of the
host's own installation does, which is what `collie host restart` is. Before it signals the
host, the client writes `host.handover` naming the host's pid and its own build. A host
signalled while that names it, and a build at least its own, hands its supervised checks
over rather than ending them: it stops collecting them, leaves their processes and records
alone, and writes
`host.handed-over` naming itself, by pid and start token, the build and the checks before it
lets go of its lock. It still ends any check it cannot hand over, such as a measurement's:
only a check a host supervises — one `collie verify` asked for, a gate's, an agent's or a
human's — can be handed over. Every other end ends
them as above: a plain stop signal, a lost lock or directory, and a watched process gone or
a crash. A client whose build is older than the host's is refused before it writes anything,
naming the build the host runs: the one it answered with, or the one it recorded in
`host.build` when it does not answer. A newer client that
asked a host to stop kills it five seconds after its grace. A host that does not say who it
is within five seconds is replaced too when `host.build`, which it writes as it starts,
names an older build of the same installation; a newer one is refused as above; otherwise
the client reports it as
`HostUnavailable` with its pid. No host is signalled before it has said which build it is: a
successor holds the lock before it writes `host.build`, so the client waits up to five
seconds for that record and signals nothing if it never comes, reporting `HostUnavailable`
rather than end a check the successor may already have adopted. One that arrives in the wait
is judged as any other, a newer build as `HostVersionMismatch`. The record names the pid, the
start token, the build and the installation it serves: a pid alone is reused, so one whose
token disagrees with `host.lock`, or is unknown on either side, is not this owner's and is
not signalled. A build from before
the token is therefore reported, not replaced, while it is silent; one that answers is
replaced as any host is. That host is asked for the same handover before it is signalled: one
too slow to answer still hears its signal and hands its checks over, and one that never hears
it is killed and hands over nothing.

Desktop starts a host the way any client does: it runs `collie bridge --as desktop` (or
`--as chat`), and the bridge starts `collie host --dir <state>` where none answers. Desktop
starts the bridge, and every other child, in `$HOME` (`CHILD_CWD` in
`desktop/src/bun/login-env.ts`), because its own `app/bin` folder is deleted when an update
replaces it. A client starts the host in its state directory, and the host `chdir`s there
itself as it starts, so a host started from any directory outlives that directory: one
left in a deleted directory could not start `claude`, `git` or Bun's shell. Neither can begin
in a directory already deleted — a compiled Bun program refuses to start there — which is
why each is started somewhere that lasts. The old
launcher's variables (`ELECTROBUN_*` and CEF's `LD_PRELOAD`) are stripped from what Desktop
gives a child, again from what a client gives a host, and from the host's own environment
as it starts (`withoutLauncher` and `leaveLauncher` in `src/env.ts`), so neither the host
nor anything it starts preloads CEF. Without Desktop's `bin` to match, a host keeps
`LD_LIBRARY_PATH` and `ICU_DATA`.

The host writes what it does to `host.log` in its state directory — its start, a stop and
whether the grace ran out, every warning the engine and the registry log, and a board build
or an RPC answer that took over 2 s, with which RPC and how long it took. A write that
fails and leaves part of a Run's record missing (its final card, frozen checks, intent seed
or oversight audit), or that leaves the host's shutdown or pairing unfinished, is an Error
line with its cause; the Run carries on as it would have. A failed dial-back from a paired
Machine, or a failed line in a Run's own log, is a warning. A cleanup listing
or sweep over 2 s in all, counting the time spent gathering what its sweepers judge, also
says that time and how long each kind took to judge, slowest first:
`the cleanup listing took 4000 ms; gathering took 500 ms; judging took task 3000 ms, worktree 500 ms`. A stream, such as
the board's or a record's `runDetail`, is meant to stay open, so only its first value is timed:
one that took over 2 s is logged as `the runDetail stream took 4900 ms to send its first value`,
or `the door's runDetail stream took …` for a record the door's thread sent. A stream that
waits for events, such as `toasts`, `verifyFollow` or `measure`, is not timed: its first value is the first
event, however long that takes. Lines are written as
they are logged, those logged while a write is in flight together in the next, so a host
killed outright loses the lines not yet written: those of the write it was making and any
logged since. Past 1 MiB the file starts
again and the previous one is kept as `host.log.1`. Look there first when a host stops
answering. What a host started by a client writes to its stdout and stderr, a stack trace
the log never saw among it, is in `host.out`: the client starts it through `/bin/sh`, which
opens that file for appending and `exec`s the host with its pid. The host keeps it to 1 MiB
by copying it to `host.out.1` and emptying it in place, checked each minute and at each
start, since renaming a file the process still writes to would not move its writes.

### Tracing the host

The engine dispatches incoming RPC frames through a microtask queue, so a burst can reach
the handlers while background work waits for a turn. It starts streams on the host scheduler.
The shared RPC handler wrapper gives front-door answers priority. A stream's lease ends on
its first value, termination or after 250 ms, whichever comes first. Its producer then loses
foreground priority and continues with the same values and errors. Idle notifications and
ongoing Measurements stay background.

A read awaiting a fresh board temporarily suspends only its own lease, so the build can
advance. The lease is restored only while live, including after errors or cancellation.
Board subscriptions keep read-your-writes coverage. The `progress` RPC and `collie_run`
use the latest completed board to pick the Run's card, even when writes are still pending.
Slice boundaries hold for at most 250 ms, and for no longer than the pass worked since it was
last held; a pass that has worked less than 10 ms is not held. Answers that never stop, as on a
Machine with many agents asking at once, therefore leave a background pass at least half the
time: one board build of about 400 cards there took 146 s when each boundary waited out the
patience, and takes 12 s now. The board's next build waits as long as the last one took, and
at most 5 s: a board that keeps moving takes half of the host's time while its builds take
5 s or less, and more once they take longer (an 8 s build then rests 5 s), and is never more
than 5 s and a build behind.

Background merge and cleanup checks read historical cards without interactive offers.
Their settlement decisions still use the same merge states and outstanding work, but do
not open clients back to the host for actions that only a front door displays.

Physical file operations and commands release only the requesting lease's background hold while they wait.
They retain its scheduler priority and original deadline. The hold returns after all overlapping
waits finish, only while the lease remains live. Errors and cancellation use the same cleanup.
`foregroundFileSystem` wraps the physical service before host components capture it; file handles
also wrap reads and writes, including those used by the platform's stream and sink constructors.
Other requests retain their holds. A late I/O completion cannot restore an expired stream lease.
The shared command runner applies the same wait through process completion and scoped cleanup.

`collie_run` reads its context through the existing model's related-Run query, avoiding polls of
unrelated live executions. An active check still reads all Runs to report other checks and usual durations.
A Flow-only read derives the same card and completion markers as the full record, without building
the unused detail or listing its attachments and evidence. Full records still include those fields.

Step steering persists only changes to its pause and note state. Entering an unarmed Step or
re-reading the same prompt's notes does not rewrite that state and invalidate the board.
Pause transitions and note receipts still persist; the live Steps keep writing their normal timeline.
Model-backed Run listings use the supplied file reader for intent and displayed controls as well.
Direct Run reads and live control decisions keep their fresh filesystem reads.

Kept cards use their source-input revisions; every Run's check marker, its `verifying`
control, is one read per build. Stamping a changed age or
record still advances the public revision, but does not invalidate the card that produced it.
File, row and observed Run-fact changes still invalidate the affected cards.

An unchanged Run control leaves the board revision alone. The forge keeps the latest
successful read time for freshness and settlement. A repeat read moves affected cards when
it changes freshness or can supersede a recorded merge. A card's due time reads the latest
evidence before marking it stale.

`bench/front-door-wait.ts` measures `verify` first values and `read` answers
against the record-open fixture's host while its live Runs keep the board building.
The harness disables OTLP and records every board-build duration through `COLLIE_RECORD_MARKS`,
including builds below the warning threshold. Missing marks invalidate a sample.

To see what the host spends its CPU on, ask it: `collie host profile` samples the running host
through the runtime's own inspector Profiler for a window, 60 s unless `--for` says otherwise and
at most 10 minutes, and answers its functions ranked by self time, with the process's and the main
thread's CPU over the window. It needs no environment variable, no restart and no collector, so it
still answers when an OTLP collector is unreachable or unconfigured; use OTLP for metrics,
latency and span trees, and the profile for where the CPU goes. One
profile runs at a time: a second asked for while one runs is refused with `invalid_state` and the
first runs on. The sampler waits out the window outside the front door's hold, so background passes
run while it samples. The host keeps each profile at
`<state-dir>/profiles/host-<time>.cpuprofile`, which DevTools and speedscope open, and does not
remove it. A sample counts until the next one, as DevTools reads it, but for no more than two
sampling intervals (1 ms each): Bun records no idle samples, so a longer gap is time the main
thread spent outside JavaScript and is charged to no function. The profile sees only the main
thread's JavaScript: the door's thread and native work show only in the process's CPU.

A host makes no spans unless telemetry is configured — either in machine-local
`~/.collie/user/telemetry.json` (mode `0600`, not Flock-synced, surviving restarts and upgrades)
or via `OTEL_EXPORTER_OTLP_ENDPOINT`, since making spans was most of what an idle host allocated.
Setting `OTEL_EXPORTER_OTLP_ENDPOINT=""` explicitly disables export even when `telemetry.json` is
present (for example in benchmarks). When configured, the host exports OTLP metrics (`/v1/metrics`,
delta temporality), spans (`/v1/traces`), and `Info`+ logs (`/v1/logs`) as gzip-compressed
OTLP/HTTP protobuf by default (or `protocol: "json"` / `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`),
under service `collie-host`, with optional `headers` / `OTEL_EXPORTER_OTLP_HEADERS` for auth.
Host metrics (`src/host-metrics.ts`) cover process RSS/heap, CPU %, event-loop lag, live Runs,
tasks, alive agents, active streams, board builds, unary RPCs, stream first-value latency, and
background passes (`git_sync`, `tend_questions`, `reconcile_artefacts`). It sends only spans that
took at least `COLLIE_TRACE_MIN_MS` (`traceMinMs`, 5 ms by default). A busy host makes thousands
of sub-millisecond file reads a second, and that many spans stalled the exporter within a minute.
A span's parent always lasts at least as long as the span, so every span sent arrives with its
parents. Every `Effect.fn` name becomes a span, for example `Board.build`, `Engine.viewOf` and
each RPC, so a trace shows where a slow board build or a slow answer spends its time, on the live
host and without a benchmark.

Configure a persistent collector (for example Elastic APM) in `~/.collie/user/telemetry.json`
(mode `0600`):

```json
{
  "endpoint": "https://apm-server.example.com",
  "headers": { "Authorization": "ApiKey <key>" },
  "protocol": "protobuf",
  "exportIntervalMs": 15000,
  "traceMinMs": 5,
  "logLevel": "Info",
  "environment": "dev"
}
```

Then restart the host with `collie host restart`. Spans cost time of their own, so compare
durations within one trace rather than against an untraced host.

A workflow is a TypeScript module, and the host runs it on Effect's own engine
([ADR-0014](adr/0014-native-workflows-run-on-effects-own-engine.md)): a
`ClusterWorkflowEngine` over a `SingleRunner`, with execution state in `host.db`, a Bun
SQLite file. The registry in `engine.ts` loads a module into a generation of its own
(`<id>@<n>`), admits a start under its request id and hands it to the engine; the store in
`store.ts` keeps what Collie adds to a Run — its Task, project, entry, input and where each
value came from, its options, its decisions and its receipts. The request id is the claim:
the same request twice is one Run, and a Run recorded and not yet handed to the engine is
handed over when the host starts again ([ADR-0017](adr/0017-one-request-is-one-run.md)).
A Task is a row of `collie_tasks` in the same file, looked up by id and written only by the
host
([ADR-draft-collies-own-records-live-in-the-hosts-database](adr/draft-collies-own-records-live-in-the-hosts-database.md)):
a fresh start sends the label its Task is opened under, and a continuation the Task's id.
Other processes list Tasks through the host's
`tasks` request. Each write tells the Run model which Task moved and invalidates the Tasks'
Reactivity key, which the board follows. The first host on a state directory imports every
`tasks/<id>.json` once and leaves the files in place.
A starting host holds only Live Runs, the Runs of Tasks that are not archived: its Store, the
engine's watch, its kept views and its start-up passes (recovery, answers, lost agents) read
no History. It registers the generations its Live Runs and unaccepted admissions use before
any of them is recovered; any other generation is registered when a Run is first routed to it,
or read by itself (its view, or its record and the Runs the record draws), so a parent resumed
in the swap still reads a child of any generation. A listing or scan of History (`run list`, the
board's sweeps, the merge watch) loads no module: a Run whose generation is not registered shows
its recorded status, and its strategies are the first hints `collie_generations` stored for the
generation, since a later write fills only an empty value: from its first registration, which
stores an empty set for a module that declares none, or from the upgrade below. The upgrade that
indexes every Run's merge requests runs after start-up; it reads an unregistered generation's Runs the same way, except that a generation
registered before hints were kept learns them once from its module's file, without registering
it. Only when that file no longer loads does it fall back to the one Input whose whole value
names a merge request, and to none when several do. A History Run is read by id when something touches it,
with its own generation, and stays History; neither the Run model nor the door's copy of it
keeps its reads, facts, indexes, record or Step stamps, or rendered plan, including a plan whose
render began while the Run was Live. A resume, a delivered steer, a Follow-up or a new Run on its Task makes the Task Live,
and its Runs join the Live set; archiving a Task drops them again, and the Run model forgets
what it read for them and the Task's card.

A Run's own records are rows of the same file, kept by `src/run-records.ts`
([ADR-draft-a-runs-own-records-are-rows-in-the-hosts-database](adr/draft-a-runs-own-records-are-rows-in-the-hosts-database.md)).
A journal, such as `steps.jsonl`, `operations.jsonl` or `steering/cards.jsonl`, is lines of
`collie_run_lines` in the order they were written. A fact, such as `intent.json`,
`landing.json` or a progress checkpoint, is one row of `collie_run_facts`, and a change to
one reads and writes it in one transaction. Each keeps the name of the file an older build
kept it in, relative to the Run's directory, with `evidence/` first for the evidence
directory's. `collie_run_activity` holds when each Run last did work: every write moves it
except the host's own bookkeeping, which is the audit trail, dispositions and what was seen.
A Step's usual time is one query over the Step rows. Only the host writes them
([ADR-0040](adr/0040-the-host-is-the-only-writer.md)); the CLI, the MCP tools and the door's
thread read them over a read-only connection (`recordsReadLayer`). The migration that made
the tables, 25, imported every Run's journal and fact files under `runs/` and `evidence/`
once, and each Run's last activity from those files' modification times, and left the files
in place. A torn last line was dropped and a corrupt one kept, so a reader that fails closed
still does. `collie host rollback` undoes it for an older build: with no host running, it
writes every row back to its file, dated by when its Run last did work, then drops this
migration's tables and its record, so the next upgrade imports the files again. It refuses
while a later build's migration is recorded, since dropping this one beneath it would never
import again ([CLI](cli.md#the-local-workflow-host)). The controls the host sets over a Run,
the relaunch records and the running checks' records are rows of `collie_controls` beside
them, imported from and rolled back to the files an older build kept. A board build reads each
journal, fact and activity it uses for all its Runs in one query.

Effect's own `clearReplies` guards a conditional SQL activity reset: it locks and checks the
expected reply before it mutates, so a stale reset leaves the newer reply and the request
state untouched, and a matching one deletes the replies with the interrupts that reply
stamped. The interrupts that arrived after it are kept, so they reach the attempt that
resumes rather than the one that parked. `test/effect-sql-reset.test.ts` and the release-set
scenarios hold it.

Once it answers, a starting host ends every check a previous host left running in its
state directory: one with a running-check record in `host.db`, or a process marked with this
installation's id. A host that has just made that id looks for none, since no process can
carry it. Each gets SIGTERM, then SIGKILL two seconds later, and is never adopted unless it
was handed over. The Run's log and `host.log` name the check and the host that left it, and
the step that ran it runs it once more.

Before that, a host of the build `host.handed-over` names takes over each check listed there
whose record names the host that wrote it, and whose supervisor is still that record's, by
pid and start token, or has written its exit status. It takes the record as its own and says
`took over check` in `host.log`. The replayed step that ran a gate's check asks for the same
check, by its Run, name, pass and command, and gets the one taken over instead of starting
another. An agent's check is finished by the host itself once it exits, and the agent's
`collie verify`, whose stream broke with the old host, asks the new one for that
Verification by the check's id (`verifyFollow`), whatever its build. A check, an agent's or
a gate's, whose process is gone with no exit status written is taken over too, and finished
as a failed Verification of stage `lost`, its stderr saying the process was lost while its
host was away, so it is no longer shown running: an agent's at once, a gate's when its
replayed step asks for it. Nothing else is taken
over: a host of any other build, or one that finds no `host.handed-over`, ends them all. No check of a Run starts while one a previous host left of that Run is
still running: one that survives SIGKILL is ended again a second later, and named again,
until it is gone.

What a check's Verification is finished from is written to `check-output/<id>.json`
before it is spawned: which check of which Run, the command as resolved, the tree it
started on, when, what it expects and where its evidence goes. A host runs the command under
a supervisor, `collie supervise-check` (`src/check-supervisor.ts`), which is the host's
child, leads the check's process group outside the host's, and carries the check's markers,
as the command does. Its record names the supervisor as the leader, so a stop, `stillRuns`
and the sweep end both. Once it has spawned the command, the supervisor writes the
command's own pid to `check-output/<id>.pid`, the one `collie verify` says it started as. The supervisor holds the command's pipes and reads both to their end,
including a child that left the group and still holds one; it writes the check's log in the
order the two streams arrived, relays both to the host for a watching client, and keeps the
last 16 KiB of each. Once both close and the command has exited, it writes them to
`check-output/<id>.stdout` and `.stderr`, then the exit status to `<id>.exit`. A host that
goes leaves it writing: those three files answer each reason a host could not take over a
check it did not start, which are that its output went to the old host's pipe, that only a
parent reads an exit status, and that its starting tree was in the old host's memory, where
`<id>.json` now keeps it. The host that ran it finishes it from what it kept; another host
finishes it from those files. They go with its running-check record.

Recovery re-enters the module as it is now. Completed Activities are reused, a question
already asked is still asked, and an agent already launched is reattached to. There is no
frozen copy of the workflow: an unchanged one resumes where it was, one edited out of shape
has no seamless-resume promise, and one whose module is missing waits, naming the file,
until it is put back ([ADR-0016](adr/0016-a-workflow-module-is-found-where-it-was-saved.md),
[ADR-0029](adr/0029-one-host-acts-for-a-run-and-a-workflows-name-decides-nothing.md)).

A human's controls are the host's to settle, whichever door they come in by
([ADR-0021](adr/0021-one-host-answers-for-a-run.md)). A hold is a flag the Run reads as a
plain Effect at its next boundary and suspends on; release clears it and resumes. A stop is
read inside the Activity that waits on an agent and suspends that Activity's own instance,
so a resume reattaches to the launch already recorded. A Run that cannot go on by itself — a
pane that will not take a prompt, a check that still fails, or none named, after its gate fixes, a workspace closed with its
checkout gone — parks with the reason and the repair, and `run resume` picks it up.

Beside the database, a Run's files are the rest of its trail: `agents/<run>/<operation>.prompt.md`
with the Output it came back with, `evidence/<run>/` with its checks' logs,
and `runs/<run>/` with its `plan/`, the review it left and the notes its agents
handed on in `handoffs/`, which the shipped workflows tell them to write there rather than in
`/tmp` and which `run show` and the Run's record list. `handoffs/` is made when the Run is
placed, before any agent of it starts, and a Claude Code agent is started with
`--add-dir <run dir>`, so its MCP servers count the Run's directory among the session's
roots and may write there. They are the Run's, so they go only when it does.
Nothing an older Collie recorded is read ([ADR-0027](adr/0027-one-engine-and-a-hard-cutover.md)),
and the host's cleanup sweep removes it once it has not changed for a day.

None of it is kept for ever ([ADR-0045](adr/0045-collie-removes-what-it-made-once-nothing-needs-it.md)
D5). A Task and every one of its Runs are forgotten together once the Task was archived more
than a year ago — its `archived_at` in `collie_archive`, read from rows without building a
board — no agent it launched is alive, no checkout it made is on disk, and no Run outside it
names one of its Runs as parent or points an input into one of its run directories. The rows go first, in one transaction under the Task's lock: each
execution's messages and replies, through `MessageStorage.clearAddress`, then its decisions,
its own records and its `collie_runs` row; a row the engine never accepted is left for recovery. Then its
`runs/`, `agents/` and `evidence/` directories, its markers, the steering ledgers that name
only its Runs, and the Task's record, whose removal keeps the Task's id in `collie_forgotten_tasks` in
the same transaction, so a stop between them cannot leave one without the other. A start
that found or carried the Task before then attaches its Run under the same lock, and opens a Task
of its own if the record has gone; a carried Task with no record is still joined unless it was
forgotten. A file a failure leaves behind has no row any more,
and the next sweep's no-row rule removes it.

<!-- prettier-ignore -->
> [!IMPORTANT]
> The run directory is internal mechanics, not an interface. Its layout can change
> without notice. Coordinate with a run through the CLI ([CLI](cli.md)) — `run show`,
> `run wait`, `run answer` — and never by reading or writing run-directory files.

Plan artefacts are the same story from the other side: `SPEC.md`, tickets, wayfinder maps
and architecture reports go into the run's `plan/` directory and never into the repository
([ADR-0002](adr/0002-plan-artefacts-live-in-the-run-directory.md)). Glossary and ADR changes
made while planning _are_ written into the repository — those are domain knowledge, not
plans. A new ADR is written as a draft named by its slug and numbered when its branch lands
([Numbering a branch's ADRs](#numbering-a-branchs-adrs)).

A plan can also move while it is being built. `implement` reads its tickets by name each
time it reaches its list, so a ticket edited since is built as it reads now and a completed
one is not built again
([ADR-0024](adr/0024-a-list-of-work-is-known-by-its-names.md)).

### Waiting for memory

Three starts wait while their Machine is Short of memory, all through `waitForMemory` in
`src/memory-wait.ts`
([ADR-draft-new-work-waits-while-its-machine-is-short-of-memory](adr/draft-new-work-waits-while-its-machine-is-short-of-memory.md)):
an agent's launch, in `launch` in `src/agents.ts` before it lists or asks
core to start anything; a Check pass, in the engine's `check` once no earlier pass is
relied on and before the checkout moves; and `collie verify`, in the host's `verify`
handler, so the CLI and the agent's tool wait alike. The reading is `src/memory.ts`'s,
taken with `memory_hold` fresh at the start and every 15 seconds after. While it waits, a
start keeps a `memory-wait` control over its Run naming what waits, its sentence,
when it began, when it last read the Machine and, for an agent's verify, that agent. The
board, the record, `collie run show` and `collie_run` read the oldest one through
`memoryWaitOf`, a card reading those of every Run it shows, and an agent's Output budget
does not run while one names it (`holdsBudgetOf`). A wait not read again for three periods
was left by a host that died, and is not read. Each start passes its Run's stop control to
the wait, which reads it again as memory frees: a stop during the wait, or as it ends,
ends it with nothing started.
The chats' agents start elsewhere, and never wait.

A Check pass and `collie verify` also pass `checkSlot`, the scope that holds a slot under
the Check cap (`src/cores.ts`) until the Check ends. Once memory and disk are free, the wait
counts the running-Checks registry's rows and each slot this host holds whose Check has no
row yet. It tests the CPU threshold and takes a free slot in the same step, so Checks
admitted together never pass the cap.

Only Checks wait for CPU. At a one-minute load average of at least `cpu_hold` times
the effective cores from `machineShare`, the slot stays free. When a cgroup limits the
Machine, the host compares `load × period` with `cpu_hold × quota` in decimal so rounding
a fractional core count cannot admit a Check at equality. The Machine setting defaults
to `1.5` and accepts `off` to disable this wait. The host uses `loadavg()[0]` on Linux
and macOS. Tests supply the first field of `loadavg` under `COLLIE_PROC`. The same
`memory-wait` control carries `cpu: true` and the reading for the card,
`Waiting for CPU on vm-mk: load 62 on 24 cores.` The host reads again every 15 seconds,
including the setting, and reports a change of wait reason in the Run's log and to
`collie verify`. A stop ends the wait, a dead host's row expires as above and rising
load never interrupts a running Check or holds an agent launch.

`CurrentCheckSlot` (`src/check-slot.ts`) links a slot to the row its Check writes, so the
two are counted once. A gate replayed after a handover waits for nothing before
`CheckProcesses.run`: claiming the Check it was handed, whose row already holds a slot, needs
none, and only when the claim fails (the command or checkout changed) does `run` wait for one
before starting the Check anew. Its `verifying` marker is published only once it is claimed
or admitted, so it is not shown as running while it queues. A handed-over Check nothing claims
has its `running-check` row replaced by a `finished-check` row in `host.db` when it exits, since
an ended Check holds no slot and only `running-check` rows are counted, so a further handover
still hands it on and the next host's replay claims its result instead of running it again.
A claim removes both rows. A slot's
release wakes those waiting for a slot at once. Otherwise they read again each period. The `memory-wait`
control carries `slot: true` so the lane says it waits for a Check slot. `machineShare` gives
the cap and the agents' Thread budget, which `launch` in `src/agents.ts` puts in every Run
agent's environment. Agents are uncapped and can outlive the Checks running at their launch.
For a Check placed by `WorkSlice`, `runAnew` sizes its budget at spawn. `checksHeld` counts the
same rows and slots as the wait, including the Check starting. The budget divides effective
cores by that count. Unplaced Checks use the cap share. So do Measurement commands, which
`adopt` starts directly for process resource accounting. Their rows count toward the cap once
they start. Successful spawns carry the budget to the row's `threads` field. `COLLIE_CGROUP`
names the cgroup v2 mount read for `cpu.max`, as `COLLIE_PROC` names `/proc`.

The same wait holds for disk: `waitForMemory` also reads `src/disk.ts`, the `df -Pk` reading
`collie doctor`'s `disk` check uses, for the state directory and the `checkout` its caller
names, and holds while free bytes are under the `reserve` its caller must state: `minimum`
(5 GiB) for a launch and a compaction, `disk-intensive` (10 GiB) for a Check pass,
`collie verify` and a measurement. A filesystem's share of its size is never read. Doctor
warns at the disk-intensive reserve, so it agrees with the wait on the filesystems both read;
its other mounts (cache, worktrees, temporary directory) hold no start. Memory short is said
first; disk
short writes the same `memory-wait` control with a `Short of disk` sentence, so every door
reads it the one way. A compaction waits too, through the `room` its `CompactionDeps` is
given by a reused agent's boundary in `src/agents.ts`, before the attempt is recorded and
asked for; it waits with `memory: false`, for disk alone. `COLLIE_DF` names a file read as
`df`'s answer, as `COLLIE_PROC` does for memory. The test Rig and every host a test starts
set both, so no test reads the real Machine's free memory or disk.

### A compaction whose completion was lost

`atBoundary` in `src/compaction.ts` records when an attempt was `asked`. An attempt still
unresolved `RECONCILE_AFTER_MS` (ten minutes) after that is settled by its port's
`reconcile`, where the port has one, in `resolved`, so a boundary's own wait and
`pollCompaction` past the budget both settle it. Claude's and Pi's read the transcript their
harness last named in the agent's telemetry (`transcriptCompacted` in
`src/compactors.ts`): a compaction line stamped since the ask is success, none is failure,
and a transcript that cannot be read is failure too. Codex and OpenCode poll their own
server, so they have no `reconcile`. An attempt recorded before `asked` existed counts from
its deadline.

### The next Fallback

`choose` in `src/agents.ts` resolves the chain twice: once for the work, and once more with
the chosen agent's usage spent, as `sameUsage` judges a spent agent. Where that second
resolution falls back, its choice is the chosen agent's `next`, carried on the ask into the
launch record (`Launched.next`) and onto a reused agent by `choiceOf`. `fallbacksOf` in
`src/launches.ts` reads the latest launch of each agent herdr still has: the board puts it on
the card's agent (`BoardAgent.fallback`), which Desktop draws under the sentence
(`fallback_line`), and the host's `fallbacks` call answers it for every unfinished Run, which
`collie usage` prints. An agent that has gone has no work left to move, and is not named.
It is worked out at launch, so it reads usage as it stood then.

### The hand-over

A Fallback mid-work builds its successor's hand-over in `src/hand-over.ts`, in the Activity
`<operation>.fallback-<n>.hand-over`. The host's side:

- `agents.handOver` reads the Intent, the plan revision (`planRevision`: a sha256 over every
  file's path and content under the plan directory), the checkout (`AgentHost.checkout`,
  `git status` through `treeOf` by default) and the Task notes (`taskNotes`: human comments
  and decisions posted after the Run's pin);
- `agentWork` adds the journal, the base and the Run's Checks from `host.evidence` and
  `host.approved`, and the pending questions from `host.asked`.

The workflow passes what only it knows as `AgentWork.handOver`. Implement passes the ticket,
the plan directory, the ticket's criteria, the last Output's answers to them, the ticket's
Checks, the ledger's findings, the builder's last Output, and for a fix the head its findings
were reviewed at (`reviewed`), which the record renders as a `git diff` starting point. `buildHandOver` keeps only what
that Output said under `decisions`, `rejected` and `next_action`. Each record is appended to
the Run's `hand-overs.jsonl` journal, its revision one past the last. With `slice: true` the
record also keeps `accepted` and every Check, and `renderSliceHandOver` renders only the
ticket, the accepted Slices, the Checks, the checkout and the Task notes.

At launch, inside `<operation>.fallback-<n>.launch`, `atDispatch` compares the record's head,
plan revision and whether it has uncommitted work with `agents.atCheckout`. If any changed,
for instance the outgoing agent left work uncommitted after the record was built, it builds
the record once more.
If that one does not match either, the checkout is appended to `hand-over-stale.jsonl` and
the Run parks on `hand-over-stale`. Its recheck reads the head and plan revision again: it
clears when they equal the last ones recorded, and otherwise records them and waits. Because
the record is rendered into the launch's prompt, the step delivery's causal key in the
Dispatcher's ledger is what keeps a duplicate or a replay from sending it twice.

## A workflow made of workflows

`child({ runId, invocation, workflow, input })` starts another workflow as part of a Run
([ADR-0022](adr/0022-a-workflow-is-made-of-workflows.md)). The workflow id is resolved in
the parent's own project, through the same search path a front door uses; the child's
schema decodes the input before a row exists; and the invocation name is the child's
identity, so a replayed parent gets the child it already has. The parent writes its child's
row as accepted and dispatches it itself.

Fan-out is a loop in a module. `readPlanRepos` reads a plan's `Repo:` and `Blocked by` lines
into waves, or refuses the whole plan before any child exists: a repository-level cycle, a
ticket with no `Repo:` line where its siblings have one, a `Repo:` that is not a path under
the root or has no checkout there, two tickets sharing one number, or a `Blocked by` line
naming no ticket of the plan. It is a pure function in `src/plan.ts` for that reason — the
refusals are decidable before a single Run exists.

## Schedules on the host's engine

A [Schedule](using.md#schedules) is fired by the engine every Run runs on, with no polling
of Collie's own ([ADR-0052](adr/0052-a-schedule-is-a-saved-start-its-host-fires.md)).
`src/schedules.ts` registers one workflow of the host's own, `Schedule`, beside the
modules' generations. It is not a module and not a Run, and the board never shows it. One
execution is one occurrence, keyed by the Schedule's name, its epoch — the request id of the
add or resume that began the chain — and the occurrence:

1. `DurableClock.sleep` until the occurrence, with `inMemoryThreshold` zero, so every
   wake-up is the persisted clock message and outlives the host.
2. An Activity reads the Schedule and decides, through `onWake` in `src/schedule-model.ts`:
   paused, removed or under another epoch ends the execution; otherwise it starts the latest
   occurrence due, so a clock delivered late starts one Run for all it missed.
3. An Activity waits for core to answer, each minute, then starts the Run through the
   registry's own start, as a fresh start is placed, under `schedule:<name>:<occurrence>`
   and the Actor `schedule`. It is admitted with `handsOver`: the receipt is written, and
   the engine is not handed the Run.
4. The execution runs that Run on its own fiber with `result`, as `children.result` runs a
   child, so the Run's end is what wakes it. The Run has its own Task and no parent row.
5. An Activity records the occurrence and what became of it, works out the next one with
   `nextOccurrence` — one that fell meanwhile at once, else the next cron time — starts that
   execution with `discard`, and forgets what the engine kept of the execution before this
   one, as forgetting a Run does.

Nothing interrupts a Schedule's execution, because the interrupt would reach its Run.
Pausing and removing only write the Schedule, and a waiting execution ends itself when it
wakes. A resume begins a new epoch; where the old chain is still waiting for its Run, the
resume leaves it the record's `running`, and that chain starts the new epoch's first
occurrence when its Run ends, with no catch-up. A host that starts asks the engine for each
active Schedule's pending execution again, with `discard`; its key makes that a no-op
unless the engine lost it.

Each Schedule is `schedules/<name>/schedule.json` in the state directory — its start, cron
expression and time zone, paused, epoch, pending occurrence, last occurrence and the Run it
last started — beside `operations.jsonl`, the trail of each change and each occurrence with
its Actor. Only the host writes either, and cleanup keeps `schedules/`. A test host given
`COLLIE_HOST_SCHEDULE_SECONDS=1` takes a sixth, seconds field in a cron expression and reads
the engine's storage each second (`entityMessagePollInterval`), so its tests wait seconds,
not minutes; every other host refuses six fields.

## Worktrees and the settled rule

`worktree.ts` owns the checkout a mutating run works in. The unit is the **branch**: git
allows exactly one worktree per checked-out branch. `git worktree list --porcelain` is
the index, and `git worktree add` creates a checkout under Collie's
`worktrees_directory`. All checkouts are managed through git, including ones whose
historical records name Herdr 1 as their manager. No terminal workspace is opened.

The Run records its checkout's path, branch, manager and whether Collie created it in
its row. `placeRun` in `engine.ts` resolves it at admission for a start and a child alike,
from the module's `checkout` declaration and the request. Agents start in that directory.
Historical root tab and pane fields remain readable but cause no layout operations.

A worktree is **settled**, and only then removed, when all five hold
([ADR-0045](adr/0045-collie-removes-what-it-made-once-nothing-needs-it.md) D4):

1. `git status --porcelain` in it is empty;
2. it holds no commit of its own: `git rev-list HEAD --not --remotes=<remote>` is empty,
   where `<remote>` is its upstream's remote, or every remote where it tracks none — never
   a hard-coded `origin`. A branch merged and deleted loses its own ref to the next
   `git fetch --prune`, and the default branch's ref still holds its commits. Where
   commits remain, HEAD being the head its merged merge request was merged at, as the
   merge watch recorded it, counts as pushed: a squash merge leaves the branch's commits
   on no branch at all;
3. nothing is in it: no live agent's terminal (its start directory or the directory it has
   moved to) other than the idle agents of the runs that finished there,
   no run still going there, and no stopped or failed run a resume would carry on there
   while its work has not landed — except that a failed run does not keep any of its
   repository's roaming checkouts, which the next roaming start would take over anyway, and
   the idle agents of the runs that finished or failed inside one hold it no more than
   their own run would;
4. its work has landed: no Task whose Runs used it still owes anything on it, as the
   board derives it (**Landed** in `CONTEXT.md`), and the merge watch read its merge
   request as merged or closed, on GitHub or GitLab (`collie_merge_requests` in `host.db`), the board
   says what settled it, or, with neither, its branch is gone from the remote; an open
   merge request keeps it, and a board that could not be built leaves only the remote
   branch to go by;
5. its Task has been Finished for an hour, as the board's end time says, or is archived;
   it opens and closes no terminal workspace.

A checkout Collie made whose branch was switched since is still a candidate, by its path
and the moment git wrote its `.git`, and is judged on what it holds now; `git branch -d`
then runs on the branch it now has. The Collie installation and any repository's main checkout
(whose `.git` is a directory) are never candidates, whatever a record says.

The checks run in that order and the first failure is what the board reports, so a kept
worktree always says which condition kept it — including a round that could not ask
core what is live, which reports every candidate as held and records nothing, so the
next refresh asks again instead of standing on a verdict it never reached.

Removal is `git worktree remove` from the repository's main checkout. The cleanup then
ends the finished Runs' leftover agents through `endAgent`, proves Quiet, and kills only
their recorded core terminal addresses. A changed terminal identity, a refused stop or a
process still running keeps the terminal. No workspace or tab is reopened for cleanup.
Any terminal that could not be closed is reported on the removal line, because the
checkout has left the listing and a later sweep cannot retry that candidate.

Once the checkout has gone the entry is a removal whatever happens to the branch — a
branch `git branch -d` refuses is what is left to look at, so the board says which branch
and what git said about it, for as long as a removal is news.

Note what condition 2 does not do on its own: a checkout is still only removed once 3, 4
and 5 hold too. Never `--force`, never `-D`: git's refusals are the last guard, so a wrong judgement here can only
fail to clean, never delete work. Only paths some run recorded with `created_by_collie`
are candidates.

Pruning is the worktree kind of the host's cleanup sweep (`src/cleanup.ts`), which runs
every ten minutes beside its merge watch and News, so it happens with no pane open. A
sweep judges every candidate without removing anything, then removes each settled one
after judging it again on its own. A board shows what the last sweep said, read from
`worktrees.json`, and never sweeps itself. One sweep runs at a time per state directory: a
sweep asked while one runs joins it and answers with its report (`sweepJoining`), and its
clock starts when it finishes. `worktrees.json` is rewritten only when something moved.

A Renovate clone under `renovate-repositories/` is its own kind of the same sweep: it goes
once no Run with a row cut a checkout from it and no checkout cut from it is left on disk.
Each use of such a clone, new or kept, gives it the forge's credential helper (see
[The forge boundary](#the-forge-boundary)), so a clone made before the helper existed gets
it on its next Run, and the checkouts cut from it share it.

Two things are deliberately not conditions. A `run start` names the checkout it is about
to work in, and that one is held whatever its state, because the run resolving its branch
in a directory that had just been deleted was worse than a late clean-up. A Control Plane does not keep a checkout merely by showing it; the live-agent, Task
and git guards above decide whether it can be removed.

## Reaching another Machine

An agent-requested Run tells its requesting host twice over the paired link: at admission
and at settlement, beside its outcome report. The `linkNotice` call validates the sending
Machine and the requesting Run's agent, and records each request once on that Run. The
Flow hangs the link under the Step whose launch made the start and keeps that placement
when settlement arrives. Settlement takes precedence over an admission delivered late.
The started Run records each try's result in `linkNotices`, shown by `collie run show`,
and keeps each notice as first sent among its records in `host.db`. Each time a paired Machine's
link comes up, `onLink` tells the reports layer. While that link stays up and anything is
still owed to the Machine, every five seconds it asks the Machine's host for its identity
and, once that answers, sends again every undelivered notice to it, unchanged and under
its request id, and every report that did not reach it (`unreached`: the Machine or its
host was not reached, as opposed to a host that refused). A report still being written or
closed waits for the next round. The receiver's `once` makes a repeat change nothing.
Nothing polls a Machine whose link is down. On one host, the Flow reads the requested Run's current facts
directly, and its link's `asOf` is null.

A News item about a Run whose Task is filed in a Project another Machine keeps is
forwarded to that Machine's Manager ([ADR-draft-news-wakes-the-project-that-owns-it](adr/draft-news-wakes-the-project-that-owns-it.md)
D11, `src/manager-forward.ts`). When the side-jobs round journals the item, the host copies
it into an outbox, `forward/<installation>/<project>.jsonl` in the state directory, and
offers what is owed there with the `managerNews` call. The receiver checks that the
sender is paired and the Project is its own and not archived, adds each item to
`projects/<project>/manager/inbox.jsonl` under the key `<sender installation>:<key>`, and
wakes the Manager, which reads that inbox beside its own Herd's News and judges both alike.
An item is settled in the outbox only once the receiver answers. One that was not taken
stays owed: the reports layer offers it again each time the link comes up, with the
notices and reports above. The receiver adds a key only once, so an offer repeated after a
lost answer adds nothing and wakes nobody. An item whose Project this host keeps is never
offered.

Run records are served by their owning host through `run-record.ts`. Intent changes,
remembered checks and override clearing take the caller's Actor and request id there;
verification runs in that host's checkout and streams its output. `verify-model.ts`
keeps the shared Schemas separate from the collector.
Once the owning host is found, its operation refusal is returned to the caller; it
does not become a search for the Run on another Machine.
The paste budget is measured on the same rendered token and sender line the Dispatcher
types, so a message is kept whole as a file rather than typed past it
([steering](steering.md#the-paste-budget)).

Each host keeps its peers in `src/peers.ts`, started in the host's scope
([ADR-0057](adr/0057-a-machine-reaches-another-over-a-paired-link.md)):

- **The pairings,** in `peers.json` in the state directory (0600): each peer's
  installation, name (core's Machine name), which side dials, and for a peer this one dials its
  `url`, its `certificate` and the `secret`.
  Repeated invitations for the same installation reuse its inbound secret, so concurrent
  first reaches agree even when their replies arrive out of order. The listener keeps
  its original certificate across address aliases as the dialler's only CA. An alias
  missing from the original certificate gets a listener certificate signed by that
  original pin, retaining earlier aliases and normal TLS hostname verification.
  A repeated opposite invitation preserves an established outgoing link and tells the
  asker to keep the incoming direction. When both Machines first pair at once, the higher installation id keeps the outgoing
  record and the lower one the incoming record, so one listener and matching credentials remain.
- **A relay socket per peer,** `peers/<name>.sock`. A client writes one
  header line, `{"as": <front door>, "client": <name>}`, and is answered with one line —
  `{"ok":true}`, or why not (`refused`, or `unreachable` with what was seen, and `waits`
  where the link waits on an SSH connection) — then speaks
  the host protocol. Behind it the relay opens a fresh WebSocket to the peer's `/channel`,
  pinning the peer's certificate as the only CA and sending the secret as a bearer, and
  pipes bytes. `as: "host"` is taken only with the relay's own host's stamp.
- **The listener,** on `0.0.0.0:47217` (`COLLIE_PEER_PORT` for a test), only while a peer
  that dials in is paired. `COLLIE_PEER_PORT=0` binds whatever port is free the first time
  and that same port every later time, by any host of the state directory (it is kept in
  `peer-port` there), and an invitation answers it: the test rig's way to
  a port no other process can take between its choice and the listen. It finds the
  installation a bearer was minted for, and declares the channel on a fresh `host.sock`
  connection as `{frontDoor: as, from: {machine, client}}` with the host's per-process
  stamp, which is what lets `from.machine` through `declare`: a channel that sets it without
  the stamp is refused.

**Dial-back.** The dialling host keeps `/control` open, with the pinned certificate and
bearer. The listener keeps one control link per installation; a newer one replaces it.
When a client opens a relay toward an undialable peer, the listener sends `{dial, as,
client}` over its control link. The peer opens `/reverse?ticket=<dial>`, then declares
the channel into its own host with the listener's authenticated Machine identity.
Tickets belong to one installation, expire after ten seconds and can be used only once.
Both relay directions refuse with `MachineUnreachable` within five seconds.

**The way to a dialled peer.** Every socket the dialler opens, its `/control`, each
`/channel` and each `/reverse`, opens through `openPeer` in `src/peer-transport.ts`
(ADR-draft-a-blocked-link-rides-the-machines-ssh-connection). Without a way given, it tries
direct, to `<url><path>`, bounded to five seconds; only where that fails, it asks the
Machine's SSH connection to forward a free loopback port to the peer's `127.0.0.1:<port>`
and dials `wss://127.0.0.1:<local><path>` with the same pinned certificate, whose names
carry `127.0.0.1`, and the same secret. The forward belongs to the socket's scope, so
whatever ends the socket cancels it. Where no connection is open, the failure says so,
names `collie machine connect`, and carries `waits: "ssh_connection"`; the dialler keeps
that in its standing for `machine list`. While a control link is up, its channels and
dial-backs go its way; while it is down, a channel runs the ladder itself. A link over SSH
stays there until it ends, and its next connect tries direct again. A client asking a
peer's host through the relay waits fifteen seconds for the ladder and five more for the
host to say who it is, so a silent direct way still ends in the SSH way's answer. The dialler declares
its way on `/control?transport=<way>[&direct=<why>]`, and the listener records it for its
own `machine list`; one that declares nothing is recorded as `direct`. The listener never
guesses from the address, which is loopback over SSH and for a peer on the same computer
alike.

**The SSH connection.** `src/ssh-connection.ts` runs every ssh command Collie sends to a
Machine. Its control path is `<state dir>/ssh/<16 hex of sha256(label, target)>`, in a 0700
directory, so a changed target is another path and the length depends only on the state
directory; one too long for ssh to bind with its 17-byte temporary suffix is refused,
naming it. `openConnection` is the one way a connection is opened, and only a front door
that can show its login runs it: `collie machine connect`, pairing, and `reach` in the
lifecycle and `collie bridge` (`pairs` on their env) where a link waits on one. It runs
`ssh -M -N -S <path> -o ControlPersist=yes -o ServerAliveInterval=15 -o
ServerAliveCountMax=3 -o ConnectTimeout=15 <target>`, not in a process group of its own,
so the master ssh puts in the background outlives the command; its stderr goes to the
command's, and it answers once `-O check` does, within two minutes. Openers that come
together, in any process, take turns on `<path>.lock` and check again once they hold it,
so one master and one SSO approval serve them all; the two minutes count the wait and
every check too. The host is given only
`sshConnection`'s handle, whose `check` and scoped `forward` are `ssh -F /dev/null -S <path> -O
check|forward|cancel <target>`, and whose `exit` is `ssh -F /dev/null -S <path> -O exit <label>`,
removing a path a master left behind: each talks to an open master or fails, so the host
never logs in, and a master that has not answered one within five seconds (`MUX_BOUND`,
Desktop's too) counts as gone. These control commands skip SSH configuration because the
control path already identifies the connection. Otherwise OpenSSH also forwards or cancels
the configuration's `LocalForward` and `RemoteForward` entries; an occupied unrelated port
can prevent a peer's control link or dial-back from opening. The master still reads the
configuration when it logs in. `-G` and the invite's session are the module's too (`resolvedHost`,
`ride`); `src/peers.ts` builds no ssh argv. A session that rides the connection is built by `riderArgv`, `ssh -S <path> -o
ControlMaster=no -o ProxyCommand=false -T <target> <remote>`: where the socket has gone,
ssh would otherwise fall back to a login of its own, and `ProxyCommand=false` fails that
fallback at once (OpenSSH 10.2 exits 255 in under 10 ms). `connect` then asks the local
host's `wake`, which ends that Machine's dialler's backoff. `test/support/fake-ssh.ts`
models all of this, logging each call as `master`, `mux <verb>`, `ride` or `login`.
Still to confirm on a real OpenSSH: that a `ControlPersist` master releases its opener's
stdio, that `-O forward`, `-O cancel` and `-O exit` act on the master `-S` names whatever
destination follows, and that a rider session with `ProxyCommand=false` runs through a
live master.

**Who opens it.** `MachineUnreachable` carries `waits: "ssh_connection"` from
`openPeer`, through the relay's answer and `peerChannel`, into the `machine_unreachable`
envelope's details, whose message names `collie machine connect <name>`. `riding` in the
lifecycle catches that one failure for a front door with `pairs`: it opens the connection
as `machine connect` does, wakes the host's link, and reaches once more, returning a
second failure as it is. Everything else — reports (`pairs: false`), Schedules, sync and
the dialler through the host's own `connectPeer` — gets the typed refusal and opens
nothing.

**Closing.** A pairing absent from core's roster stays paired: an existing connection
may predate the roster, and absence alone grants no authority to forget it. `machine list`
says it is not added. Only `collie machine forget` (`machineForget`) removes one: the
host's `unpair` tells the peer, forgets it and ends its connection, then core is asked
`machine.rm`.

**Core's machines.** `Herdr.machineList` reads core's
`machine.list`, each machine by core's name, its ssh target the last word of the `via`
Collie gave it (`viaTarget` in `src/ssh-argv.ts`). A list core could not be asked for is
`roster: null` with `rosterFailure`, never an empty one, and Desktop's `rosterOf` reads that
as a failure: it routes nothing from it and asks again, so a Desktop started before its core
does not stay without the Machines core goes on to list. `collie machine add` opens the Machine's
connection with `openConnection`, then calls `machine.add {name, via}` with
`viaCommand`: the rider's own argv (`-S <control path>`, `ControlMaster=no`,
`ProxyCommand=false`) without its remote line, which core appends. With no master on that
path it exits 255 at once, logging in nowhere, so core's own retries never raise an SSO
prompt; `collie machine connect` reopens the master and calls `machine.connect`, which
dials at once. `test/machines-core.test.ts` proves it with a fake core that runs each `via`
through the fake `ssh`.

The listener sends a heartbeat every fifteen seconds. Silence past that interval ends a
control link. Reconnection backs off from one second to one minute, resetting after a
live link. `doctor` reports a listener whose port is occupied, as does `machine list`;
it notes a link live over SSH and warns, without failing, about one that waits.
`machine list` reports `live` with its transport, `connecting` with what each way saw, or
`away` with its time and reason. Each host keeps running its local Runs while its peer is away.

`src/channel.ts` is the one declare-then-pipe: `collie bridge` hands it stdio, the listener
a WebSocket, as does the dial-back. The client side is `connectPeer` in `src/host.ts`, which opens the relay, asks
`identity` and refuses a far host of another build, naming both, without ever starting or
stopping it; and `asksRun` in `src/lifecycle.ts`, which asks this host, then each peer, then
each core Machine not paired yet, for the Run a command names. `test/peers.test.ts` proves
the link with `test/support/peers.ts`: two real hosts, each with its own fake core, paired
through a fake `ssh`.

**Pairing.** `ensurePaired` first opens the Machine's SSH connection with
`openConnection`, whose login and SSO approval show on the command's stderr, or finds it
open and asks nothing. `pairWith` resolves the core Machine's
`HostName` with `ssh -G` and runs
`collie --json machine invite --for <installation> --name <this Machine> --address <HostName>`
there in a session that rides that connection. One that went before the invite fails
with what ssh said, never a login of its own. The invite is bounded to two minutes; a
timeout closes the session and says which Machine did not pair. The invited host makes its certificate with `openssl` the first time,
mints or reuses the installation's secret, keeps the pairing
and starts listening; the asker's host keeps its side and opens the relay. A relay path
longer than a unix socket takes (104 bytes on macOS) is refused rather than truncated.
Only a front door that can show the login pairs (`pairs` on its env): a host's own jobs
are refused with "not paired yet".

Pairing updates are serialized, including the certificate and listener. Changing a
Machine's saved name or connection details replaces its relay and control link.
After freeing an occupied listening port, `collie machine list` retries the listener.

**Forgetting.** An explicit forget tells the peer over the relay as `host` (`forget`,
which the peer applies to the installation the link authenticated) and drops the pairing.
A peer with nobody left dialling in closes its listener.

**Keeping peers level.** `src/flock-settings.ts` holds the latest-edit merge shared with
Desktop. On link-up, and when the host sees `config.json` or `settings-set.json` change,
it takes later peer edits and gives the peer its later edits over a `host` channel.
Each edit keeps its timestamp. `gitlab_host` is excluded in both directions.
The receiving host's `flock.by` names the peer that shared the edits.

On link-up between releases, the newer host runs an upgrade through `shell`, then asks
`refresh` to start the older Machine's own new CLI detached. Awaiting that CLI inside a
shell would let the old host kill it during shutdown. The newer host checks identity
until the new host answers, within thirty seconds. Failures appear in `machine list`
and are retried on the next link-up. Development checkouts never take part.

## The core boundary

`src/herdr.ts` keeps its historical name but is exclusively the adapter to herdr-core.
Its methods call `src/hc.ts`, whose JSON-RPC requests and framed streams use the selected
core socket. There is no Herdr 1 CLI, socket, session discovery, layout or fallback.
`test/support/fake-hc.ts` serves the same protocol for tests; its requests cross a real
socket, and its replies are checked against the pinned OpenRPC schema.

The host and CLI read Machines through `Herdr.machineList` and core's `machine.list`.
Desktop reads `collie machine list`, adds with `collie machine add` and removes with
`collie machine forget`. Login commands still use `src/in-terminal.ts`; a Claude login
over SSH uses `src/script.ts` to select the platform's `script` implementation.

Desktop reaches each Machine through `collie bridge`. For a paired Machine that command
runs locally with `--machine <name>` and pipes the local host's relay; for SSH it runs on
the remote Machine. Bounded shell calls carry commands and credentials over the door.
After an upgrade, `refresh` asks the Machine to run its new CLI and replace its host.
Interactive logins ride the shared SSH connection with argv from `src/ssh-argv.ts`.
Desktop opens that connection through `collie --json machine connect <label>`, displays
SSO lines from stderr, and checks the master before its next use. Both that command and
every bridge run with `KSSH_NO_BROWSER=true`. A kssh `ProxyCommand` without a key would
otherwise open a browser login on each of Desktop's retries; with it, kssh fails saying
"run 'kssh login'". `desktop/src/bun/kssh.ts` reads that as the `ssh-login` state, and the
`ksshLogin` call runs `kssh login` on this computer, then wakes every route.

Each Machine's `desktop` channel is its _door_, and Desktop holds one per shown Machine, by
installation (`DoorMap` in `desktop/src/bun/machine.ts`), for as long as its board stream
runs. When a door closes under a call, Effect's RPC client ends the call with an interrupt;
Desktop says it as a failure naming the Machine and the request it was made under, where
every call through the door has its refusal said. Only the caller's own interrupt stays an
interrupt. A Run's details are not tied to one door: they ride whichever door the Machine
has now, and when it closes or breaks they wait for the next, woken by the map's change
rather than a poll.

Files reach a Machine the same way. The Flock chat's `collie_read`, `collie_glob`,
`collie_grep`, `collie_write` and `collie_edit` (`desktop/src/bun/file-tools.ts`) are
answered by the host's `readFile`, `glob`, `grep`, `writeFile` and `editFile` over the
chat's channel (`src/host-files.ts`), never by ssh or scp beside the bridge. A file a start, a follow-up or a steer carries goes
the same way: through the Run's Machine's `upload`, once a day per file and Machine
(`desktop/src/bun/carried.ts`, `src/uploads.ts`), so a host only ever receives paths on its
own Machine. The file tools are
Desktop's own tools, not the Toolkit's, so Native chat's reach is unchanged.

Go to pane asks the host to resolve the Run's live core terminal. The focus reply must
contain `at.core`; a legacy pane id is not a terminal address. Desktop starts local
`herdr-core connect` and attaches either the local address or the Machine-qualified
remote address. It says `hello {framed: true}` and `terminal.attach` with 1000 lines of
history, then draws the first paint and every DATA frame (`attachCore` in
`desktop/src/bun/terminal.ts`). Reconnect resolves the current address again. A missing
core address reports No pane without launching an old terminal controller.

Keys go back as DATA and a resize as RESIZE; xterm.js keeps the history and sends its own
mouse reports. Each DATA is credited once it is handed on to be drawn. Core streams no more
than 256 KiB ahead of that credit, so a terminal holding a whole window undrawn is that far
behind: Desktop closes the stream and attaches again for a fresh paint rather than draw
core's backlog. Core's CLOSE ends the terminal with its reason and exit code.

### Settings shared across a Flock

Collie's settings are one list, `src/settings.ts`: each key with its kind, its choices, its
default and what it refuses. It is pure, so Desktop's view bundles it, and Desktop's
Settings and the host's `setSettings` decide through `parseSetting`.
Every write of one goes through `setSetting` in `src/config.ts`, which records the time in
`settings-set.json` beside `config.json`; a value written before anything recorded one is
dated by the file's own time.

Desktop keeps the Flock's settings in `flock-settings.json`
(`desktop/src/bun/flock-settings.ts`). On each board Snapshot — a Machine connected or
reconnected — and after an edit in its Settings, it reads the Machine's `settings`, takes
each key whose edit is later than the one it holds (`takeFrom` in
`desktop/src/shared/flock-settings.ts`), and gives the Machine what it lacks with
`setSettings`, which the host writes only where that edit is later than its own. The latest
edit of a key wins everywhere ([ADR-0043](adr/0043-a-shared-setting-is-its-latest-edit.md)).
A Machine whose collie has no `settings` yet fails the read, is left alone, and is synced
once Desktop has upgraded it and it connects again.

### The Flock chat's Machine rule

The Machine rule (`machineRule` in Desktop's own `settings.json`, beside `proactive`) is not
one of the Flock's settings: only the Flock chat chooses between Machines, so no Machine is
given it. Every turn's `UserPromptSubmit` hook (`desktop/src/bun/session.ts`) adds it as
context, built fresh from the saved text and the Machines Desktop reaches at that moment,
named as the cards name them, with Local marked as this computer; a turn Desktop starts
with News goes through the same hook. An empty rule adds nothing. The system prompt says
what the chat does with it, and Collie never parses it: a start still names
`<machine>:<workspace>`, and one that names no Machine while several are reachable is
refused as before. `collie_machine_rule` (`desktop/src/bun/flock-tools.ts`) reads the rule
back or replaces it, through the one write Settings uses; it is in the Flock chat's toolkit
only, not among the Collie tools both chats share.

### The Standing direction

`standing_direction` is one of the Flock's settings, so its text and last edit come from
Desktop's Flock settings on every turn. `standingDirectionContext`
(`src/standing-direction.ts`) words the block for every chat, and an empty direction adds
none; the Flock chat puts it in the `UserPromptSubmit` hook on Claude, in the bracketed
note on Pi and in the context input after the human's words on Codex, beside the Machine rule. `collie_direction` reads it or replaces it through
Settings' edit path. A host refuses an edit of it from the `agent` front door
(`setSettings` in `src/host.ts`), and nothing that decides Authority, a Go, a Confirmation or
admission reads it
([ADR-draft-a-humans-standing-direction-outlives-the-chat](adr/draft-a-humans-standing-direction-outlives-the-chat.md)).

### Settings shared across a Flock

Collie's settings are one list, `src/settings.ts`: each key with its kind, its choices, its
default and what it refuses. It is pure, so Desktop's view bundles it, and Desktop's
Settings and the host's `setSettings` decide through `parseSetting`.
Every write of one goes through `setSetting` in `src/config.ts`, which records the time in
`settings-set.json` beside `config.json`; a value written before anything recorded one is
dated by the file's own time.

Desktop keeps the Flock's settings in `flock-settings.json`
(`desktop/src/bun/flock-settings.ts`). On each board Snapshot — a Machine connected or
reconnected — and after an edit in its Settings, it reads the Machine's `settings`, takes
each key whose edit is later than the one it holds (`takeFrom` in
`desktop/src/shared/flock-settings.ts`), and gives the Machine what it lacks with
`setSettings`, which the host writes only where that edit is later than its own. It asks
even with nothing to give, since that is what tells the host a Desktop shares its settings,
which it then says. It takes no value `parseShared` refuses, and never `gitlab_host`,
whose token Desktop holds. A Machine's reply is taken into the settings as they are by then
(`flockSync`), so an edit made during a sync survives, and an edit taken from one Machine
goes on to every other connected one. Opening Settings syncs every connected Machine too.
The latest
edit of a key wins everywhere ([ADR-0043](adr/0043-a-shared-setting-is-its-latest-edit.md)).
A Machine whose collie has no `settings` yet fails the read, is left alone, and is synced
once Desktop has upgraded it and it connects again.

### Prompt delivery and environment

The first prompt waits for the harness's own readiness through the controls installed by
`compactors.ts`: Claude's status line, pi's session-start sample, Codex's App Server, or
OpenCode's server. OpenCode's first prompt is passed at launch. A readiness timeout parks
the step without typing into a terminal that may not yet be ready.

`agentPrompt` returns a `Submission` from `terminal.send`: `started: true` is `observed`,
no answer about a turn is `unobserved`, and `started: false` gets one `terminal.keys`
Enter and returns `pressed`. The text is never sent twice to recover an Enter. A core
refusal to send while blocked defers delivery. The Dispatcher preserves the distinction
between a refused request and an unknown transport outcome in its ledger.

While awaiting Output, the Dispatcher checks whether an unobserved delivery was taken.
Evidence from the harness can confirm it; an unresolved delivery eventually parks the
step for a human. `run deliveries --reconcile <id> --as sent|not-sent` records that
decision. An agent blocked at a dialog is left to clear it.

`env.ts` reads Collie's own names: `COLLIE_ROOT`, `COLLIE_STATE_DIR` and `COLLIE_CWD`.
It ignores the old `HERDR_*` invocation context and removes every such key from child
environments. The default state directory deliberately stays
`~/.local/state/herdr/plugins/cego.collie`, so existing Runs, credentials and ledgers
remain in place. `COLLIE_USER_DIR` overrides the user's layer under the installation;
`COLLIE_CLAUDE_MANAGED_DIR` overrides where Claude's managed settings are read.

The PATH shim pins `COLLIE_ROOT` to the installation. Without it a compiled runner
finds its own installation through `process.execPath`; only development from sources
falls back to the current directory. Worktree placement is Collie's own
`worktrees_directory` setting.

### Checking core against its schema and live

Collie runs its agents on herdr-core (`hc`,
[ADR-draft-collie-runs-its-agents-in-herdr-core](adr/draft-collie-runs-its-agents-in-herdr-core.md)).
`src/hc.ts` is its client: plain JSON-RPC on the session socket, frames after
`hello {framed: true}`, and one decoder per method it calls, in `replies`. All agents run there
([Agents on core](#agents-on-core)).
`hc-pin.json` names the `hc` release and its archive checksums, and the
`released.openrpc.json` of that release, committed as `hc.openrpc.json`.

The wire is checked twice, because each check misses what the other catches:

- `test/hc-contract.test.ts` builds every reply `hc.openrpc.json` allows for each method in
  `replies` — each object with only its required fields and with all of them, and each
  alternative of each field — and every one has to decode.
- `bun run probe:hc` (`tools/hc-probe.ts`, in the `ci` workflow's `static` job) downloads the
  pinned `hc`, checks it against the pin, starts it on `HC_SESSION=collie-probe` with
  scratch XDG directories, and drives run, list, get, read, send, keys, events and attach
  through the decoders. It fails if a reply does not decode, if a process of that binary
  outlives the core it stopped, or if an entry appeared in or left core's default state,
  config or runtime directory. Only this caught hc 0.1.14's `terminal.list` without the
  `machines` its schema requires, which `replies` therefore allows to be missing.
- `bun tools/hc-probe.ts --harness claude|codex|pi`, run by hand, starts that installed
  harness in a terminal of the same scratch core and sends it a prompt as Collie does, with
  no `caller` to a terminal started with `no_parent`. It passes once the prompt is on the
  harness's screen without core's `<hc from="…">` mark, which 0.1.14 puts on no plain send,
  and the harness has answered it and reported `idle`, `working` and `done`. A pin that
  starts marking sends fails it. It costs one turn of the harness's model, and asks for an
  answer rather than a file because Codex's sandbox cannot write where the host restricts
  unprivileged user namespaces.

The test rig's fake core (`rig.startCore()`, `test/support/fake-hc.ts`) records each call in
the rig's log, and checks each of its own replies against
`hc.openrpc.json`: one the schema forbids is answered as an error naming it, so the test
that caused it fails. Bumping the pin is editing `hc-pin.json`, copying that release's
`released.openrpc.json` over `hc.openrpc.json`, and passing both checks.

### Agents on core

The core socket is `HC_SOCKET`,
else the `socket` core's own `config.toml` names (under `XDG_CONFIG_HOME`, else
`~/.config/herdr-core`), else `<session>.sock` under core's runtime directory, `HC_SESSION`
naming the session (`default` when unset). All of it goes through `src/herdr.ts`:

- **Launch** is one `terminal.run` with the agent's name, the labels `run`, `operation`
  and `task`, its cwd and `no_parent`: it is the Run's agent, not a child of whatever
  started core. Its env includes the profile's file-held values and excludes every `HERDR_*` key.
  `collie` in that terminal knows itself by `COLLIE_AGENT`, which the host confirms against its Runs.
  It also carries `COLLIE_OWNER_STATE_DIR`, `COLLIE_OWNER_RUN` and `COLLIE_OWNER_AGENT`, set
  only where the launching host's own environment has none, after the profile's env so a
  profile cannot replace them: a host an agent started, its
  core and its agents all still name that outermost agent, so the outer host's
  [agent-process sweep](#agent-leftovers) reaches the whole nested stack.
  Every `terminal.run` Collie sends, the board's and chat's too, carries the host's own
  `PATH` under that env: core finds the program on the `PATH` it is handed, and a core that
  another Machine's SSH dial started has a bare system one, without the harness.
- **The board and chat** (`keepTerminals` in `src/side-jobs.ts`) are started again on each
  terminal core says ended or was removed. A round that leaves either unstarted waits before
  the next — a second, doubling to five minutes — since core says a terminal it could not
  start was `removed`, and retrying on that is a start a few milliseconds, for good.
- **Delivery** is `terminal.send`. One that answers `started: false` gets one Enter
  (`terminal.keys`), and the Run's log says so. Core's `blocked` refusal maps to Collie's
  `agent_blocked`, and its `unavailable` (a terminal still starting) stays `unavailable`;
  the Dispatcher holds a step's send on either. A refused Enter, or either call left
  unanswered for two minutes, is `unknown`: the text may already be typed.
- **Status** reads and waits on an agent's moves, the roster and ended terminals (`told`
  in `src/herdr.ts`) share one `events.subscribe` per socket. A status read holds it
  until it drops, even when a wait already has it open; a wait holds it while open, and
  one that joins late starts from a copy of the current agents. Each event is applied
  once, in place, and carries only the agent it moved, which each roster wait applies to
  its own copy. A subscription per wait made the host
  apply each event once per wait, copying core's terminal map each time, which starved
  the board.
  OpenCode reports none of its own, so its launch adds Collie's reporter plugin
  (`opencodeReporter` in `src/harness.ts`) to `OPENCODE_CONFIG_CONTENT`, after the
  operator's plugins, and edits no settings file. It reports its own session's OSC 7501,
  and writes that session's id once to `<step>.session` in the Run's directory, skipping a
  subagent's. Collie records the id as the launch record's `agentSession`.
- **The first prompt** of an OpenCode agent goes in at launch, as `--prompt`, since it
  reports no readiness to wait for. Its later prompts are sends.
- **A Claude or pi agent** is launched with `--session-id` and a fresh id, which the launch
  record keeps as its `agentSession`; the registry's incarnation keeps none, since core
  lists none. A Codex agent's is the thread its App Server has for it, read once its first
  prompt is in; an OpenCode agent's is the one its reporter writes.
  pi has no question tool, so its per-launch `.tools.ts` registers Collie's
  `ask_user_question` (`piQuestionTool` in `src/compactors.ts`). The tool hands its call to
  `collie herdr compaction <control dir>` as the payload Claude's `AskUserQuestion` hook
  gets, so it is recorded in the same `questions.jsonl` and becomes the same Decisions, and
  a call short of standard gets the hook's repair as the tool's result. A call repaired
  rather than posted is recorded with `repair` (`in-reply`, or `by-delivery` for a Codex
  call whose repair goes as a Delivery), so the call after it is posted whatever it holds.
- **Questions reach the host** by a [Moved fact](../CONTEXT.md), and the host tends only
  what it names (`questionsLayer` in `src/host.ts`): a delivery queued, a decision closed
  or a Collie Check on the Run's checkout ending names its Run, which covers every agent the
  Run launched; an agent's turn, start, end or changed status, and a `wrote` notice from a
  harness hook, name the agent, which covers its Runs' delivery queues. When core's event
  stream is subscribed again, each agent whose status differs from before it dropped is
  named too, though not counted as a Moved fact. The decisions and human deliveries a tend
  reads are selected for the named Runs only, so another Run's history adds nothing to it. One tend reads those agents' `questions.jsonl` and external
  submits, opens their questions, sets aside one a message typed in the pane has
  overtaken, and sends those Runs' queued deliveries. A board change names nothing and tends
  nothing. The hook that records a question, and the one that records a prompt typed into
  the pane, send `wrote` naming the agent's control directory. A hook that cannot reach the
  host still writes its file and exits 0; the host's start pass tends every Run once, so a
  question asked while no host listened opens at the next start. A superseding steer's
  grace ends on a timer of the layer's own, which names every Run graced to that moment. A step waiting
  on its agent still looks at its questions on the harness clock, but `questions.jsonl` is
  only appended to, so it is read again only once its size or mtime has changed; a read
  that fails is not kept, so the next look reads it again.
- **Stop** at the Run's end is `terminal.kill`.
- **Resume.** What each agent was started with, less its credentials and its Run's
  authority, is kept as the Run's relaunch control in `host.db`, one per agent, until it is
  ended. The host follows core's events, and on subscribing and on each terminal that ends,
  starts again every agent of a running Run that `terminal.list` no longer has: a new
  `terminal.run` under its name, in its cwd, with its harness's resume of the recorded
  session (`claude --resume`, `codex resume`, pi's `--session-id`, `opencode --session`).
  Codex gets a new App Server, and no permission flags: the thread keeps its own, and
  Codex 0.166 refuses them on a remote resume. Once every lost agent is back, one whose
  Output is still out and that has no question open is told it was restarted and to carry
  on, then its step's pointer. OpenCode 1.18.30 ignores `--prompt` beside `--session` on a
  session with a conversation, and its TUI takes no keys for a while after its server is
  up, so its reporter, loaded on the resumed session, reports it idle first. The message is
  then posted to `/session/<id>/prompt_async` on its own server where compaction gave it
  one, or sent through core where it has none, and kept in the Dispatcher's ledger like any
  delivery. No idle within the launch wait, or a refused post: the Run's log says it was
  not resumed, and nothing is typed. The Run's own revival leaves such an agent to the host.
  Starting one again and ending one take the Run's `relaunch/<run>.lock`: an end waits out
  a start already under way and ends the terminal it started, read from the operation's
  launch record, and a start after an end finds no record and starts nothing.
  Recovery follows the started generation's recorded terminal and session, including
  later operations that reused it. Older generations keep their own launch records;
  a missing session never borrows one from an earlier generation with the same name.
- **A Task** is its record and the `task` label: placement opens no workspace, and a
  Task's `workspace` is null. A start on a branch one of its Runs was placed on joins it,
  archived or not, and makes it Live again; once Cleanup has removed that Run's checkout, its
  branch is read in the repository it was started from. Its checkout is removable an hour after it is
  Finished, seen or not. Rename, focus and close update no terminal layout. A Run that asked for a workspace of
  its own gets a git checkout (`checkoutFor` in `src/worktree.ts`).

An agent's incarnation is its core terminal address, marked `backend: "core"`.
Historical entries without that marker remain readable but are gone as delivery targets.
They neither fall back to Herdr 1 nor authorize automatic resurrection. New relaunch
records and the core event stream govern recovery of core agents.

Agent names reserve space for both their leading letter and generation suffix, including
long numbered ticket names. Older launches may have truncated that suffix. Replay,
revival, role reuse and steering retain those persisted names. A matching saved core
start can also bind its name before the launch record exists. If another spelling is
already listed without enough identity to reconcile it, the launch waits with an explicit
reason instead of starting another worker.
A rollback after new names have been recorded must retain this persisted-name binding;
an older binary that only recomputes the truncated name cannot safely revive that work.

## The forge boundary

Collie reaches GitLab and GitHub through one interface, `Forge` in `src/forge/forge.ts`,
with an adapter per forge: `src/forge/gitlab.ts` runs `glab`, and `src/forge/github.ts`
runs `gh` ([ADR-0050](adr/0050-a-merge-request-is-its-forges.md) D1), or asks its forge
over HTTP with that CLI's token (below). Each forge's doctor
checks sit beside its adapter, in `src/forge/gitlab-checks.ts` and
`src/forge/github-checks.ts`, and a workflow's content file for one forge
(`<name>.gitlab.md`, `<name>.github.md`) may name that forge's CLI. A caller asks the
forge of the merge request in front of it (`forgeOf(ref)`, from the reference's host), and
gets answers rather than CLI calls: whether the CLI is ready for a host, who it is logged
in as, one merge request as the panel, how far a merged commit is deployed, the commit a
tier's newest successful deployment has (`deployed`, which a Release Run reads stage and
production by, a rollback included, since the release rolled back to is older than the
merge), and a note. A pipeline read whole by its address (`pipeline`) names each job with
its state and address, a job waiting to be started by hand as `manual`: GitLab's manual
job, or a GitHub job waiting on its environment's approval.
An operation is added to the interface when its first caller moves onto it.

### The calls that go over HTTP

These calls go to the forge in-process through the [`forges`](https://forges.link) library,
pinned to one exact version, rather than through `gh` or `glab`
([ADR-draft-a-forge-is-asked-over-http-with-its-clis-login](adr/draft-a-forge-is-asked-over-http-with-its-clis-login.md)):

- The CI job reads a check left to CI is proved by: `job`, `baseJob`, `targetJob`,
  `retryJob` and `runStatus`. Each sends the REST requests its CLI sent, a merge request's head included.
  On GitHub a job's id is its Actions run and job, `<run>/<job>`, read from the check
  run's URL. `retryJob` reruns that run's failed jobs (`rerun-failed-jobs`), and `jobLog`
  is `gh run view <run> --log-failed`. A gate job, such as Collie's own `test`, needs the
  jobs that ran the work: rerunning only the gate re-reads the same failed results, and its
  own log shows none of the failing tests.
- The merge request reads: `details`, the panel, and `forBranch` and `fromBranch`, a
  branch's merge requests. GitHub's `details` is one GraphQL query for every field `gh pr
  view --json` asked for, its check contexts paged; GitLab's reads the merge request, its
  `/approvals` and its `/discussions` together, and says it has unresolved threads when a
  resolvable note is unresolved. A branch's merge requests are the REST list filtered by
  source branch (GitHub's `head=<owner>:<branch>`, so a fork's same-named branch is not
  one), read page by page until a short page.
- Branch protection, `protects`, and deploy status, `liveTier`. GitHub pages its
  deployments and reads their latest statuses and commit comparisons; GitLab reads
  environments, successful deployments and their merge-bases on the same routes as glab.
- Stage's `stagingEnvironments` pages environments and deployments through the same
  transport. Selected-job attribution includes earlier attempts, and a refused read
  leaves the deployed environments unknown so their claims cannot be given back.
- Issues, review posting, my open merge requests and the login: `issues`, `fileIssue`,
  `commentIssue`, `post`, `mine` and `login`. These use the library's modelled thread and
  user operations. A review posts one note, then an approval only where asked. Lists are
  read to the end; GitHub's issues exclude pull requests.
- Review reads, replies, merging and release reads: `readReview`, `reply`, `merge`,
  `deployed`, `tagPipeline` and `pipeline`. They keep their REST routes; GitHub reads the
  pull request, review threads, default merge method and merge queue through GraphQL. Comments,
  reviews, threads, deployments and pipeline jobs are read to the end. A failed merge is
  read back to distinguish one that landed, a moved head and a refusal; a timeout,
  network failure or 5xx never resends the merge.

The CLI keeps readiness and the doctor's checks,
cloning, the credential helper, opening a browser, and commands an agent or reviewer is
told to run, including job logs: the Machine still needs its CLI logged in. Only
`src/forge/` imports `forges`, and
`test/forge-boundary.test.ts` fails on an import anywhere else.

**ForgeHttp** (`src/forge/http.ts`) is the Effect service that sends them. It keeps a
`forges` provider per forge host, provided live in both front doors: the host's
`foundationLayer` and the `collie` CLI. Its token is the CLI's login for that host, read
by **credential reads**, the only commands it runs:

- GitHub: `gh auth token --hostname github.com`. The token is kept until a 401.
- GitLab: `glab config get oauth2_expiry_date --host <host>`, then `glab config get token
  --host <host>`. An empty expiry is a personal access token, kept until a 401. An OAuth
  token is kept until its expiry, checked against Effect's Clock before each request.
  `glab config get` never refreshes one, so once the expiry has passed, ForgeHttp runs `glab
  auth status --hostname <host>` first: that builds glab's API client, which refreshes the
  token and writes it back. A refresh that fails answers as not ready.

One credential read per host is in flight at a time, so concurrent calls on a cold cache
share one, and two refreshes never race. A host whose CLI gives no token answers as not
ready, with the reason `ready` gives, and is sent nothing. After a 401 the token is read
again once and the rejected request sent once more, a write's included, since a forge that
answers 401 applied nothing. A second 401 answers unavailable, naming the login command.
No other request is resent by Collie: a write that times out, fails on the network or gets
a 5xx may have been applied. A failure is an answer, never a defect: its reason names the
forge, the HTTP status and the forge's message, and a rate limit's reset. Interrupting a
call aborts its request.

`runStatus` and `pipeline` take their addresses from agent text. GitHub accepts only
github.com. GitLab's is asked only where glab's own
config or keyring holds a token for that host, read with `env -u GITLAB_TOKEN -u
GITLAB_ACCESS_TOKEN -u OAUTH_TOKEN glab config get token`: glab hands an environment token
to every host, and that token is never sent to a host an agent named.

The fake forge (`test/support/forge.ts`) answers from one model through three faces: the
Runner face (argv), the FakeBin face (an executable on `PATH`) and the **HTTP face**, a
`fetch` answering the same routes, accepting only the token the CLI hands out, and logging
every request. In-process tests give `fakeForge(...).layer`, ForgeHttp over the HTTP face
and the Runner face, to the operation. A spawned host's credential reads go to FakeBin, and
`COLLIE_FORGE_API`, read only by ForgeHttp, points every forge host at the HTTP face
`serveForges` serves on loopback. Baseline workflow scenarios serve both fake forges for
the whole scenario, and replacing a forge's model on `PATH` switches its HTTP face too.
Their host sessions are bounded to 30 seconds, so a missing fake response cannot leave
the suite waiting for the test harness's longer timeout.

A test that runs a merge request read through the CLI's
`PATH`, rather than a model, gives it `forgeHttpOnPath` (ForgeHttp over whatever `glab` or
`gh` is on `PATH`, answering each request as `<cli> api <route>`), or runs it with
`runOnPath`. `tools/forges-benchmark.ts` times `job` or `details` over the CLI and over the
library against a live pull request and merge request.

A checkout Collie clones keeps a credential helper for its forge's host in its own git
config, and no token: GitLab's asks `glab config get token --host <host>` at each use and
answers as `oauth2`, and GitHub's is gh's own `gh auth git-credential`. An empty helper
entry before it drops whatever helper a global config named, so a stale credential there
never answers first. Setting it again changes nothing.

`protects(project, branch)` says whether a branch, pushed or not, is protected: `true`
where it is the default branch or matches any protection rule or ruleset, whatever the rule
allows, and `null` where the forge cannot say. Both forges are read over HTTP with their
CLI's login. GitLab reads the project's default branch and every page of its protected
branches, matching their wildcards; GitHub reads the default branch, the rules active for
the name (`rules/branches/<name>`), and the classic protection rules' patterns through
GraphQL. A Claude agent's launch reads it for the branch its Run's Task created, and only
`false` gives the agent the history allowance, whose one way to push rewritten history is
`collie run publish --force-with-lease`; that publish reads it again before pushing
([What a Claude agent's auto mode is told](using.md#what-a-claude-agents-auto-mode-is-told)).

Three operations carry a merge request through its review and merge. Collie decides on
what the review read says, never on an agent's Output
([ADR-0050](adr/0050-a-merge-request-is-its-forges.md) D4):

- **`readReview(ref)`** reads the state and head, the merged commit with who merged it and
  when, approval, whether an external reviewer asks for changes, mergeability, the
  pipeline at the head, and every comment. GitLab reads the merge request, its approvals
  and every page of its discussions; GitHub reads the pull request and every page of its
  issue comments, review comments, reviews with a body, and review threads. A comment is
  `person`, `bot` or `system`, and one rule in `src/forge/review.ts` decides for both
  forges which are **external** (a person's, not by Collie's login) and **answered** (a
  later comment by Collie's login in its thread, any comment by Collie's login linking it,
  or a resolved thread). **Approved** means the forge's rules are met without Collie's
  own approval, except on a GitHub branch requiring code owners' review (below): GitLab counts each approval rule again without Collie's login (the
  approvals read is one rule where the tier has no approval state). Where GitLab returns
  approval rules, the reported approvers are the distinct usernames recorded on those
  same rules, excluding Collie's login. This binds a release go to the approvals used for
  readiness without mixing snapshots from two endpoints. Approvals outside all rules are
  not included; with no rules or no approval-state endpoint, the approvals endpoint still
  supplies the names. See GitLab's [approval details](https://docs.gitlab.com/api/merge_request_approvals/#retrieve-approval-details-for-a-merge-request).
  GitHub's `APPROVED`
  stands where Collie's login has no approving review, else only where others reach the
  base branch's required count, from its protection and rulesets. Where the branch
  requires code owners' review, `reviewDecision` decides: `APPROVED` is approved,
  `REVIEW_REQUIRED` is not. There Collie's own approval counts when its login is a code
  owner, so a merge request only Collie's login approved can read approved: no
  independent approval is required beyond what GitHub requires. A count that cannot be
  read is not approved, and the read says why.
  An unapproved read also carries the **approval wait**: the target branch, each rule
  still wanting approvals with its name, kind (`code_owner`, `rule` or `branch`),
  required and given counts (Collie's login not counted), and `who` may give them, and
  `mine`, whether the logged-in user may. GitLab's `mine` is the approvals endpoint's
  `user_can_approve`; its rules and `who` (eligible users, then groups) come from
  `approval_state`, and where that is refused (below Premium) the one rule is the merge
  request's own count with `who` null; `mine` still comes from `user_can_approve`.
  GitHub reads two rules apart: a `code_owner` rule while code owners' review requests
  are outstanding, listing the users and teams requested (`who` null where any requested
  reviewer cannot be read; where the requests themselves cannot be read no owner is
  assumed outstanding, and on a branch requiring code owners' review `mine` is null),
  and a `branch` rule while the other approvals are short of the base
  branch's required count, with `who` null. Where the branch's protection cannot be
  read, the wait keeps the branch and invents no count: only an outstanding code-owner
  rule, or none. GitHub's `mine` is false for the pull request's author and for a login
  whose approval already stands, since a second review by it adds nothing; true for a
  requested code-owner user, or, with no code owner outstanding, where the count is short
  and the login has write access; and null where only a team or an unreadable reviewer is
  requested, where the rules cannot be read, or where GitHub does not say the login's
  permission, since a team's members are not read. Null is **unknown**: it never puts
  the Task in Needs you. A Task with several Runs waiting on approvals shows the one that
  is the logged-in user's, else the first; a review that parks drops its approval wait.
- **`reply(ref, comment, body)`** posts `body` as it is: in the comment's thread where it
  has one (a GitLab discussion, a GitHub review comment's replies), else as a new comment.
  It never resolves a thread.
- **`merge(ref, head)`** merges through the forge's REST merge endpoint at `head`, never
  `glab mr merge`, whose `--auto-merge` defaults to on. GitLab passes no squash, so the
  project's setting stands; GitHub uses the repository's `viewerDefaultMergeMethod`. It is
  never an admin merge or auto-merge. It answers merged (with the merged commit, read
  back), already merged (with the commit, head, who and when), head moved, or refused with
  the forge's reason.
- **`pipeline(url)`** reads a pipeline (a GitHub workflow run) by its URL: whether it
  succeeded, and each job's state. A job waiting for somebody to start it by hand — a
  GitLab `manual` job, a GitHub job `waiting` for approval — reads as manual, and
  `host.readTag` counts it as not finished.

A Run merges through `host.merge`, never through `merge` itself, so that it lands with a
**landing record** (`src/landing.ts`), kept as one of the Run's records in `host.db` and as
lines in its log. The attempt, naming the merge request, the head and when, is written before
the forge is asked; it becomes landed with the merged commit when the forge answers that
this call merged it, and withdrawn on a refusal, a moved head, or a merge someone else made
first.

**The merge watch** (`settleMerges` in `src/merges.ts`) reads the merge requests of Live
Tasks' cards and of Runs still watching one, and never an archived Task's. It stops every running or waiting Run
whose work is a merge request, and that began before it merged: the work landed, so what is
still building it is done. A Run's work is that merge request, by MR id and whatever Task it
is in, when it opened it, was given it as its target, or is on its source branch in the
owner's checkout. A Run waits on that work too when every child of it still going is that
work, as a plan waits on its builder, unless it is a fan-out, whose later waves may not have
started; a sibling working on another merge request, or on none
yet, is not stopped, however many of the Task's merge requests are recorded. It leaves running the Run that landed it, and every Run up that Run's
parent chain, since a Release Run under an implement Run has more to do after the merge
(tag, stage, production), and its parents wait on it. It decides this from the recorded
landing and the parent chain, never from a workflow's id
([ADR-0029](adr/0029-one-host-acts-for-a-run-and-a-workflows-name-decides-nothing.md)): a
landed record for that merge request spares, and so does an attempt this host process is
making now, since the watch can read the merge before the call records landed. A withdrawn
record, or one for another merge request, spares nothing.

A round reads every merge request a Watch is watching before any other forge lookup (the
History board, a branch's merge request, where a merged one was deployed), and judges those
Watches (`settleWatches` in `src/mr-watch.ts`) as each answer comes in, so a slow lookup
elsewhere delays no wake. It is read at a shown card's pace when a card names it, bare
`mr:` included, or shows a Run watching it, and only there: one a card first finds from its
branch waits for that pace, not the card's. A row judged then is checked for a Stop or Hold on its own, not
against the whole live roster. A Watch wakes only when its merge request is read; the
round's end only redelivers a wake already recorded. A new head's 5
minutes count from the time the forge answered with it: every kept answer, from a round or
a card's refresh, carries that time as `read`, and the time it was asked as `asked`.

An attempt with no outcome, left by an earlier host process, is settled on the forge's word
before it spares anything, by one rule (`settleAttempt`) that a replayed `host.merge` uses
too. A merge request still open has nothing to settle: the replay withdraws the attempt and
merges. One merged by Collie's login at the attempt's head, no earlier than a minute before
the attempt was written, is the merge whose answer the restart lost, and becomes landed.
Any other merge is someone else's: the attempt is withdrawn, the replay answers merged
outside this Run, and the watch stops the Run and its parents. Where the forge cannot be
read, the watch stops nothing for that merge request until it can. Collie's login is the
operator's own, so a hand merge by that login, at the very head that was approved, after
the attempt, cannot be told from Collie's, and is taken as the merge the go asked for.

The interface decodes the library's issues into the shared issue shape. Filing an issue
uses the returned number and URL. An issue or review write that fails is not sent again,
apart from the single resend after a 401. An issue write with no answer, or a 5xx, and any
failed review, says to inspect the issue or merge request before retrying, since a lost answer
may have followed a successful write; one the forge refused with a 4xx, or never sent for want
of a login, says only why.

The Host service chooses the forge of the Run's recorded checkout. Before publishing,
it applies Conversation redaction and checks text against other checkouts, including
their remote paths. A refusal is a `WorkflowError`, with no issue call sent. This privacy
inventory is the checkouts under the Projects root and Collie's worktrees directory, to
six levels and including hidden, nested and linked ones, plus every checkout a Run in the
store or an open workspace is in. The walk never looks into `node_modules`, `.git` or tool
directories such as `~/.cache`, `~/.local` and `~/.claude`, and keeps eight filesystem
calls in flight at most. The walk is kept for two minutes per Projects root, so a batch of
findings shares one; the Runs, the workspaces and every checkout's remotes are read
on every check. Building the inventory propagates
inspection failures, and taking longer than a minute refuses the issue. Git's common directory decides which
checkouts belong to the Run's own repository. Remote paths and host-qualified identities
are checked, including URLs with ports and SCP syntax. The registry lends each workflow
its Machine report using the same Run views and `reportOf` reading as the CLI, including
Run identity, parent and status.
Recovered workflows read reports after every saved generation has been registered, the same
gate a Run's lookup of its own generation waits on.

An adapter runs its commands through a `Runner` (`src/mr.ts`), the same seam the tests
fake. `test/support/forge.ts` is a fake of each forge built on one model of a forge, with
three faces: a Runner answering the argv its adapter uses, a `FakeBin` executable on
PATH, and HTTP served on loopback for host-driven tests, all answering from the same model.
`test/forge.test.ts` runs one
contract against both. `test/forge-boundary.test.ts` fails on a `glab` or `gh` invocation
in `src/` or `workflows/` outside its adapter, and on workflow content that names either; its
allowlist names each file that still does, with the ticket that moves it.

### Host migration order

Effect's SQL Migrator applies only IDs above the highest recorded ID. A lower
migration added later would silently disappear on upgrade. `test/migration-order.test.ts`
checks the sorted IDs from `Migrator.fromRecord(migrations(...))`, including computed
keys. Only 5, 25, 52 and 57 may be absent. The loader currently supplies 25, 52 and
57 through constants. Reusing an ID or leaving another gap fails with that ID.

On cego/collie the required `test` job runs the same test on the merge group's
integration commit. Two branches can each pass with the next ID. Once the first
lands, the second must pass against that target, which means renumbering and
submitting the new head. The fake queue test feeds the combined loader result
back through GitHub's queue removal and merge responses. The Release scenario
keeps the feature checks green while the combined loader fails. Release gives
back the claim and parks with the queue's reason. After a push and resume, it
proves the new head and asks again before enqueuing it. Enforcement on GitHub
depends on the ruleset below. Without a queue Collie refuses a direct merge when
either `src/store.ts` or `src/run-records.ts` changed, or the diff cannot rule that out.

### Merging through a merge queue

Where a pull request's base branch has a merge queue, which GraphQL's
`repository.mergeQueue(branch:)` reports, the GitHub adapter's `merge` does not call REST's
merge. It calls `enqueuePullRequest` with `expectedHeadOid` set to the head it was asked to
merge, unless the pull request is already in the queue at that head, as after a host
restart. It then reads the pull request every 30 s for up to two hours, Collie's CI bound.
A merge the queue made at that head answers `Merged` with the queue's merge commit, and any
other merge answers `AlreadyMerged`; a pull request the queue removed answers `Refused` with
the reason of its latest `RemovedFromMergeQueueEvent`; a moved head answers `HeadMoved`; a
transient failure of the merge-method read, the queue read or the enqueue answers `Transient`. One
still queued after two hours is dequeued and refused as timed out, so nothing merges while
no Run waits on it. Where GitHub refuses the dequeue, the adapter asks again at every read
and answers only once the pull request is out of the queue or merged. GitHub attributes a
queue's merge to `github-merge-queue`, and a GitHub landing attempt left while queued
settles as landed when that login merged it at the attempted head. A repository without a queue merges
through REST as before, and GitLab's merge is unchanged.

Collie's own master is meant to require its queue, by the ruleset in
`.github/rulesets/master.json`: a merge queue squashing as master's history does, and the
CI gate `test` as its required check, which `ci.yml` also runs on every merge group. Apply
it with

```sh
gh api -X POST repos/cego/collie/rulesets --input .github/rulesets/master.json
```

only once a Collie release carrying the queued merge is installed on every Machine that
releases cego/collie. Release runs on the installed Collie, and an older one's REST merge
cannot land a head on a branch that requires a queue.

## Connections on the host

A Machine's host owns its [Connections](../CONTEXT.md)' renewal and health, so both go on
with Desktop closed
([ADR-draft-a-connection-renews-on-the-host-and-alerts-when-broken](adr/draft-a-connection-renews-on-the-host-and-alerts-when-broken.md)).

**Slack's grant.** `SlackGrantRecord` (`src/slack-grant-model.ts`, pure, so Desktop shares it) is
either a `grant` — `sessionId` minted at each interactive sign-in, `signedInAt`,
`generation` (1 at sign-in, one more per renewal), `updatedAt`, and the client id, tokens,
expiry, user, team and scopes — or a `signed_out` tombstone with `signedOutAt`.
`compareSlackGrantRecords` is the one total order every host, peer and Desktop applies: the
later of `signedInAt` and `signedOutAt` wins, a tie going to the sign-out; `sessionId` breaks
ties between equal `signedInAt` across different sign-ins, and within one sign-in `generation`,
then `expiresAt`, then `updatedAt`. `src/slack-grant.ts`
keeps it in `$XDG_CONFIG_HOME/collie/slack-user-grant.json`, written atomically at `0600` and
only when the record is newer than the one on disk; a grant rewrites `slack-user.env` in the
same step so `collie doctor` and older readers see the current token, and a tombstone removes
it. One semaphore per grant file serializes every write and renewal, so the 5-minute round
and an on-demand caller never spend the single-use refresh token twice; `renewSlackGrant`
given the refresh token its caller saw does nothing when another renewal already replaced it.
Tokens are cut from every error (`redactSlackTokens`).

`probeSlack` and `slackUserToken` (`src/slack-credentials.ts`) read the grant first: an
expired one is renewed before `auth.test`, and a `token_expired` from `auth.test` renews once
and asks again. A Machine with only `slack-user.env` is read as before and cannot renew.
`SLACK_FIX` names signing in again in Desktop, never opening Desktop to renew.

**Renewal windows and peers.** `connectionRefresh` (`src/connection-refresh.ts`) runs as a
syncer on `CONNECTION_REFRESH_EVERY` (5 minutes, `src/syncers/connections.ts`), first at
start. `isSlackRenewalLeader` makes the host whose installation id sorts first among itself and
its live peers the leader, renewing at `SLACK_RENEW_BEFORE_MS` (60 minutes) before expiry;
every other host waits for `SLACK_FALLBACK_RENEW_BEFORE_MS` (25 minutes), so it renews only if
the leader's grant has not arrived. A renewed or newly taken record is pushed to every live
peer (`pushSlackGrant` in `src/peers.ts`, skipping the peer it came from). Each peer link,
when it connects, syncs the grant after settings and definitions (`syncSlackGrant`): it reads
the peer's `slackGrant`, keeps the newer, and gives the peer its own with `setSlackGrant` when
that is newer. When Slack refuses a refresh token (`invalid_refresh_token`, `token_revoked`,
`invalid_grant`), `renewSlackGrant` asks the live peers (`querySlackGrants`) and adopts the
newest record newer than its own, which is how a partition that let two hosts renew heals
itself; only with none does Slack read `broken`. The same round renews a glab OAuth2 login
within `GITLAB_OAUTH_RENEW_BEFORE_MS` (30 minutes) of glab's `oauth2_expiry_date` with
`login.refresh` (`refreshGitlabOAuthOnce`), skipped where an environment token is set, and
clears the 30-second probe cache.

Desktop (`desktop/src/bun/slack-user.ts`) keeps the interactive PKCE sign-in and sign-out,
which mint a new `sessionId` or a tombstone and hand it to each host through
`giveSlackGrantToHost` (`desktop/src/bun/credentials.ts`, wired in `desktop/src/bun/index.ts`):
it reads the host's record and sends its own only when newer, falling back to the old
`slack-user.env` give on a host without the RPC. It has no renewal timer. `adoptFromHosts`
takes the newest record the connected hosts hold before it reads channels or gives a Machine
what it lacks.

**The `docker` probe.** `probeDocker` (`src/connection-probes.ts`) reads
`${DOCKER_CONFIG:-$HOME/.docker}/config.json` and nothing else: no socket, no network. No file,
or no `auths`, `credsStore` or `credHelpers`, is `absent`; an unreadable file or bad JSON is
`broken` with the file's path. Each inline `auth` is decoded to `user:password` and, where the
password is a three-part JWT with a numeric `exp`, an `exp` in the past makes the reading
`broken`, naming each expired registry and its expiry, with `docker login <host>` for each.
Otherwise it is `ok`, naming the registries, the credential store and the nearest expiry. A
password, base64 blob or JWT never reaches a reading.

`containerRegistryAuthError` (`src/verify-model.ts`) classifies a failed `Verification` from its
stdout and stderr tails. It needs both a container context (`Error response from daemon:`,
`docker:`, `podman:`, buildkit's `failed to solve:`, a `/v2/` URL and the like) and an
authentication signal (`unauthorized`, `authentication required`, `no basic auth credentials`,
`Go to … to get your CLI password`, `token expired` and the like), so an ordinary failing test
that prints "unauthorized" is not taken for one. It names the registry where the output does,
and the fix. The host's `verify` reports a match to `ConnectionHealth`; `checksAt` in
`workflows/release.workflow.ts`, the gate loop in `workflows/delivering.ts` and
`workflows/tune-up.workflow.ts` park the Run as `login-missing` on it before any fix round.
That cause never heals, so no Heal is started.

**`ConnectionHealth`.** One host service (`src/connection-health.ts`) owns each Connection's
state, persisted without secrets in `connection-health.json` in the state directory:
`seenOk`, `state`, `since`, `detail`, `fix`, `consecutiveTransient`, the `runId` that
raised it and the `since` it already notified. Readings come through `observe` with a source
— `sweep` from `connectionHealthMonitor` every 5 minutes, `read` from the `connections` RPC,
`setSlackGrant` and `host.connection(id)`, `caller` from a failure — and `reportFailure`,
which clears the probe cache and probes that Connection again. A probe that reads `ok` stands only
when the reported reason was transient; otherwise the caller's reason and fix stand as `broken`.
A probe that reads `broken` or `absent` stands, except that a caller's non-empty fix replaces an
empty probe fix or the generic `DOCKER_LOGIN_FIX`, with the caller's reason as the detail. A probe
that fails leaves the caller's reading. The rules:

- `ok` sets `seenOk`, clears `since` and the transient count, and so ends the alert.
- `broken` opens an alert at once unless `isTransientConnectionError` (a timeout, refused or
  reset connection, a 5xx, and no auth or config word) holds for a sweep or read; that opens
  one only on the second in a row.
- `absent` opens one only when `seenOk` was set, an alert is already open, or a caller reported it.
- `clearIntentional("slack")`, on a `signed_out` record, forgets the entry, so a sign-out
  raises nothing and clears an open alert.

`since` holds for the whole episode, so a later reading changes the detail without
re-notifying. The episode's first entry publishes a `Toasted` (`connection-broken`, sound
`request`, honouring `notifications.connection-broken`) with an empty `runId` when no Run raised
it; Desktop's `formatToastBody` then shows only the Machine. `news` in `src/side-jobs.ts` writes
each active alert to every live Herd's News under `connection:<id>:<since>` with `decision`
significance and holds it, so recovery supersedes it; a change to the alerts runs a News pass of
its own. The Slack notifier skips `connection-broken` about Slack.

**Callers.** `forgeHttpLayerWith({onAuthFailure})` (`src/forge/http.ts`) calls back when a request
is still refused after its one re-read and retry, or a login that was ready is gone; the host
wires it to `reportFailure` for `gitlab` or `github`, and `withForgeHttp` lets a caller
inherit the host's layer rather than build one without the hook. In `src/engine.ts`, the host's
Slack calls — the notifier, `shareForApproval`, `slackTarget` and `reconcileReviewSlack`'s
`onConnectionFailure` — report `slack` only on `isSlackAuthFailure`, so a correlation miss stays a
Run note; Helle's claim, holder and release calls report `helle` on `isHelleConnectionFailure`
(a credentials error, 401 or 403); and every `host.connection(id)` reading is observed with
the Run's id. A Run that falls back still raises the alert.

**Protocol.** The front door gains three RPCs and `PROTOCOL` stays 5. `connectionAlerts`
streams `ReadonlyArray<ConnectionAlert>` — the current list, then each change — to any actor;
Desktop and `collie board` (`boardSnapshotFrom`) take an older host's missing stream as no
alerts. `slackGrant` and `setSlackGrant` carry tokens, so the host refuses every actor but
`host` (a paired peer over its pinned-TLS link) and `desktop`; each call is audited in
`slack-grant` with only the record's kind, session, generation and times, trimmed to 50.
`ConnectionId` gains `docker`, which an older client's `HostConnections` decode drops.
Desktop forwards each Machine's alerts as the `ConnectionAlerts` `FlockItem`, and sends an
empty one when that Machine's route is removed, merged or loses the stream.

## Definitions and layers

`discovery.ts` owns where a workflow module is found: project `.collie/workflows/`, then the
user's `~/.collie/user/workflows/`, then the installation's `workflows/`. Two entries with
one id in a layer are an error, and a broken override is reported rather than fallen
through. `authoring.ts` reads a module without running it — it loads, constructs and
typechecks it — which is what `collie workflow check` and `workflow show` report.

`definitions.ts` owns persona layer lookup, `extends:` overrides and validation; `yaml.ts`
splits a persona's frontmatter from its body over Effect's YAML parser and writes a key back
when forking. The merge semantics are canonical there and in
[Authoring](authoring.md#forking) — change both together.

An unknown harness, model or effort, and a persona or skill that is not
installed, are refused before an agent's tab opens.

## Trust

`trust.ts` handles a harness's own "may I work in this directory" question, answering it
where that harness looks for the answer rather than driving its dialog. For claude that is a
read-modify-write of `~/.claude.json`, a file claude owns — which is why it is done once per
directory, atomically, and with a backup. `start` in `agents.ts` calls it before each
agent's harness starts, for the agent's own directory, and only once per directory and
harness in a Run. What the user sees and how they configure it:
[Using Collie](using.md#trust-the-first-run-in-a-repo).

## Compaction at a work boundary

`compaction.ts` owns one policy and `compactors.ts` the four harness adapters behind it
([ADR-0007](adr/0007-compact-a-reused-agent-at-a-work-boundary.md)). Two places call it,
and they are the only two places a reused agent is given new work: `engine.ts`'s prompt
loop, for a step that keeps an earlier agent, and `handoff.ts`, for a Run handing its
result to another Run's live agent. A liveness nudge and a mid-step recovery message go
through neither, which is why neither is a boundary.

A reused agent is given work only once core reports it `idle` or `done`. At a step's
boundary `turnEnded` in `agents.ts` polls core's status first, with no budget while the
agent is `working` or `blocked`, and only then samples its context, asks it to compact or
sends the step. A status core cannot give ends the wait, and so does a stop of the Run,
which sends nothing. The wait is outside the Dispatcher's transaction, because that holds
the agent's ledger and a steer would otherwise wait for the turn to end. The Run log
says once that the step waits, and how long it waited.

Only sending the compaction request takes the Dispatcher's transaction. Reading the
context and polling an attempt run outside any, with a channel that refuses to send, so a
steer is never refused behind them: the transaction refuses a second one for the same agent
in the same process. A compaction is waited on for five minutes (`COMPACTION_WAIT_MS`, the
host's `compactionWaitMs`). Past them `settle` answers `waiting` rather than parking:
`boundary` in `agents.ts` shows the reason through the host's `parked`, which raises
needs-you once, and goes on polling the same attempt with `pollCompaction` at the poll
interval. Only the harness's correlated outcome ends it; on either outcome the attempt and
the note are cleared and the step is sent, through its own transaction. A stop of the Run
ends the wait and sends nothing, and a host restart finds the attempt on the control record
at the next boundary and waits there.

An agent's controls live in `<state>/compaction/<agent>/` rather than in its Run's
directory, because the agent outlives the Run that launched it — the same fact the
registry exists for. That directory holds the control record, the helper the launch
generated, and the telemetry the harness's own interface appends; an unresolved
compaction attempt is on the record, so whichever process reaches that agent next
refuses to dispatch past it. That telemetry is a bounded file independent processes all
write — a status line, a hook, the host — so every write takes the file's own lock, and
the cap drops the oldest lines while keeping the session line and the newest few
compaction events. Those are what a waiting Run polls for: a file the cap had taken the
binding out of reads as an agent nothing is known about, and the Run waits out its budget
for an answer that had already arrived. Installation through agent startup holds a per-agent PID
lock outside the controls directory. Cleanup takes the same lock and rechecks `agent
list` before removing controls or stopping an endpoint. A parallel launch therefore
cannot mistake an agent still starting for a stale one; a failed launch releases its
lock, and the existing PID-lock recovery handles a process that crashes. An endpoint is
stopped only while its recorded pid still runs the recorded command, read from
`/proc/<pid>/cmdline`, or from `ps -ww -o command=` where there is no `/proc`, as on macOS.
Installation reads the process start time independently of its command line, which can
briefly be empty during exec, so that a later server death still has a recorded identity.

A Codex agent's work runs in its App Server, not its pane, so a Run's stop goes through
`stopAgent` in `src/compaction.ts`, under the agent's control lock, before its pane is
closed: the port's `stop` (`src/compactors.ts`) proves the server by its recorded pid,
start time (`/proc/<pid>/stat`, or `ps -o lstart=`) and command, and by its threads being
in the agent's directory; notes its running turns and its session (or, without `/proc`,
its descendants); sends it one SIGTERM, which drains it; sends `turn/interrupt` for each
turn; waits for it to exit; and gives each noted process of its session still running one
SIGTERM. A thread no user message has materialized has no in-progress turn: its turns are
read as none only when `thread/read` reports it `idle` with no turns and
`thread/turns/list` refuses it with JSON-RPC `-32600` and Codex's "not materialized yet"
text, after its directory has been checked. Codex has also refused such a thread with
`-32601`, "list_turns is not supported yet", while `thread/read` reported it paginated: its
turns are read as none only when `thread/read` reports it `idle` with no turns,
history mode `paginated` and an empty preview, after the same check. Any other refusal, or
either one on a thread that fails its conditions, fails the stop before any signal is sent. Nothing gets a second signal: the record keeps what was signalled and what was
noted of the server's session, and a later stop of the same record interrupts again and
signals only what it has not, proving survivors from that note after the server has gone.
Every sweep stops a kept record again. The record is removed only once the agent is
Quiet; otherwise it keeps the state reached, what was still running, and every step is a line in the Run's
`agents.log` with the full thread and turn ids, the endpoint, the pid and the transcript.
The stand-in server the tests run in its place is `test/support/codex-server.ts`.

Every end of a Run's agent goes through `endAgent` in `src/agent-end.ts`, including a
Run's stop, a Fallback's retirement and worktree cleanup. It proves the live terminal
matches the launch record, stops the harness where its work runs, requires Quiet, and
records the end in `agents.log`. Terminal cleanup kills only the proven core address.
An agent whose identity or stopped state cannot be proved is left running and named.

Where its work is in its pane (Claude, Pi, OpenCode, and Codex without its controls) and
`endAgent` closes the pane itself, it requires Quiet after the close. A launch records the
process at its terminal's root in its launch record as `root` (`rootOf`: core's terminal pid
from `terminal.list`, with its start time). Before the close, `paneProcesses` takes that root and the pane's root now, drops one
whose pid is another process, and notes each one's session with `sessionOf`, so a pane that
already died still has its processes checked. After the close, `settled` waits up to two seconds
for what the hang-up ends, sends each process still running one SIGTERM, and waits out the
stop's budget. What is left makes the end `NotQuiet` with `left`; the Fallback's
retirement records the agent and `left` in the Run's `not-quiet.jsonl` journal and parks
with the cause `predecessor-not-quiet`, whose recheck clears once none of `left` is still
the process noted and `keptFor` keeps no control record of the agent. Where no root can be
named, the end logs `<agent>: Quiet not confirmed: <why>` and the close stands as the stop.

Every path that replaces an agent or releases what it worked in goes through the same stop
first. `installControls` stops a record left under the name it installs and fails
`NotQuiet` rather than delete it; the Agents service turns that into a parked launch. A
Fallback's retirement stops the agent that ran out whether or not core lists it, and parks
where it cannot prove the agent is its own. A launch
checks for a stop before it starts an agent and again after, and starts it and writes its
launch record as one uninterruptible step, so a stop that lands in between finds the agent
and stops it. The stale-controls put-down at launch and the Cleanup sweep run the stop for
an agent core no longer lists and keep a record that is not Quiet, with its reason, and
`collie cleanup`'s listing says so from the record. Each of them tells
the Run that launched the agent, in its agents log. Until a record is gone, `mayWrite`
makes its directory in use, for a takeover and for Settled, while its server or anything
its last stop left running is still alive.

### Agent leftovers

What an agent detaches (`setsid`, `nohup`, a `collie host` it starts) leaves its pane's
process tree, so closing the pane does not end it. Every process an agent starts inherits
`COLLIE_STATE_DIR`, `COLLIE_RUN` and `COLLIE_AGENT`, and the `COLLIE_OWNER_*` triple naming
the outermost agent ([Agents on core](#agents-on-core)). `markedProcesses` in
`src/agent-leftovers.ts` finds them, from `/proc/<pid>/environ` on Linux and on macOS from the
kernel's `KERN_PROCARGS2` (`src/darwin-processes.ts`), whose environment strings keep their
boundaries, so neither an argument nor another variable's value passes as a marker, and never
names the host itself or its parent. The `agent-process` cleanup kind
(`agentLeftoversSweeper` in `src/cleanup.ts`) judges each process by whichever of its two
triples names this host's state directory: it goes when that Run has succeeded, failed,
stopped or ended or its latest disposition is `superseded`, or when the Run is still live and core lists no agent of that name; it is
kept while its agent is running, while core cannot list its agents, while its Run is unknown
to this host, and while it is in the session of its agent's still-open pane, or that session
cannot be read. A process of a
nested host carries the outer agent only in its owner triple, so the outer host reaches the
whole nested stack and the nested host leaves it alone. `endLeftover` signals each process
on its own, never a whole group: SIGTERM to the process and to each member of the group it
leads, then SIGKILL to those still left after the grace, a member born during the SIGTERM
too. Before each round it re-reads every one's markers and re-judges it, so a member the
sweep would keep, the host, its parent, or a process that has since become another agent's
is never signalled. A member that has dropped its markers is judged by the leftover's, and the
leftover itself only by its own, so a fresh verdict that keeps the leftover keeps its group too.
A leftover still alive when no round may signal it is reported kept, not ended. A listed process's reason
names its executable from `/proc/<pid>/comm` or the kernel's executable path, never its
arguments. Removing it re-reads its markers and re-judges that process against a fresh
core listing. An agent `endAgent` closes — idle, by a Run's stop, by a Fallback's
retirement or as lost — has its own leftovers ended at once with `endAgentLeftovers`, and
its Run's agents log says how many, rather than waiting for the next sweep.

## The registry and sessions

A **session** is the registry's scope for a directory. Historical session and workspace
keys remain readable so existing registrations retain their identity. A new scope uses
the checkout directory, with no Herdr session or workspace.

`registry.ts` records which long-lived agents a scope still has:
one entry per agent, whatever its Run or role, so a panel's seats and every Run started
from the same place are all there. The register is `collie_agents` in `host.db`, written
only by the host when it launches an agent
([ADR-draft-collies-own-records-live-in-the-hosts-database](adr/draft-collies-own-records-live-in-the-hosts-database.md)):
other processes, `collie doctor` and the board's actions among them, read it through the
host's `registered` request, and the first host on a state directory imports every
`agents/<register>.json` once and leaves the files in place. Registering an agent drops the entries registered before
its launch listed core's agents that the listing did not have; one registered since is kept,
since it may be a seat that started alongside it. A question or a hand-off looks only at the asking Run's lineage —
`Place.lineage`, the Run and the Runs it was started from or whose `runs/<id>/plan` it builds — so `handoff.ts` gives one run's
result to a live agent of the Run it came from rather than starting a second one, and
never to an unrelated Run's agent in the same role.

Each entry records an **incarnation**: the terminal address and `backend: "core"`.
An agent name may be reused, so it does not identify a process. `verifyIncarnation`
requires the core marker and matching live name, address and terminal identity before
anything can be sent. A historical incarnation without that marker is `agent_gone`.

Each Run saves that binding on its variant and carries it into continuation steps.
Another Run taking the same role must not replace the first Run's identity proof.
Missing identities and deliberate renames are not recovered by guessing.

An entry from before incarnations decodes as one without the field, and that is
**fail-closed**: it can still be stopped and pruned, but nothing is ever sent to it —
`deliverable` is false and `liveRole` returns null with `no_incarnation`. The alternative
would be a hand-off delivered to whichever agent happens to be in that pane now.

## The Dispatcher

`dispatcher.ts` is the only code that sends text to an agent, and a test reads every
source file to keep it that way. Six callers used to send independently — the next step's
prompt, a repair, a nudge, two hand-offs and a compaction request — none of them aware of
the others, so a hand-off from the board and a nudge could land in one pane
in either order.

`Dispatcher.transaction(deps, entry, body)` holds one agent's ledger for the whole of
what a caller wants to do with it: it revalidates the incarnation against a fresh
`agent list`, hands `body` a `Channel` bound to that identity, and lets the ledger go when
`body` returns. Only the host writes a ledger, so holding one is the host's own: a second
transaction for that agent fails at once, saying the ledger is already open, and a channel
used after its transaction closes is a defect.

`channel.submit(text, draft)` writes `reserved` **before** it calls core and settles it
after: `submitted` where core took it, `failed` where core refused, `unknown` where the
transport never answered. Those last two are different facts — one is a decision, the
other is nobody knowing — and only `unknown` blocks the same work from going out again
until a human reconciles it. Nothing is ever retried automatically. What blocks a repeat
is the **causal key**, not the text.

Ordering when several messages are due for one agent: `interrupt` before `now` before
`boundary`, and within a mode, correction, steer, step, repair, follow-up, hand-off,
nudge, and a compaction last of all. A compaction goes out only with nothing else in
flight, and it travels on the caller's channel — `atBoundary` takes the channel as an
argument, so the ports never take a lock of their own.

Steering queued for an agent with `mode: boundary` is composed into the **front** of its
next prompt as a `## Steering` section, not queued behind the work: a steer that arrived
after the task text would be read after the thing it was meant to change. Each composed
item is its own delivery with its own id and its own acknowledgement, and its ledger line
names the prompt that carried it.

A human's steer is a delivery like any other: the host sends it to the Run's agent through
the Dispatcher, with the same incarnation and harness-capability checks, and says whether
it was delivered rather than that it was accepted for sending. Nothing is typed into a pane
on another Run's behalf.

## The Herd and its Home

A **Herd** is one core session, keyed by the canonical path of its socket. A directory
would conflate sessions in one repository and split one session across repositories.
Shared conversation, budget and elections live under `<state>/herd/<herdKey>/`, where
the Home works. Historical directories remain intact.

The proposals journal is the Herd's rows of `collie_proposals` in the host's `host.db`,
written only by the host and read by other processes through its `proposals` and
`proposal` requests; the first host on a state directory imports each
`herd/<herdKey>/proposals.jsonl` once and leaves the file in place.

The **Home** is one core terminal the Machine's host keeps: `collie-chat`, which runs the chat's harness. `keepTerminals` in `src/side-jobs.ts` starts it when core does not list it as live, once when the host starts and again on every tick of
`terminalsEnded`, core's event stream, so one that ends — a crash, a rebuilt binary, a
human quitting it — is started again under the same name, with `no_parent`, so it is no
other terminal's child. Chat starts on a new session each time, with the harness
`chat_harness` names then. There is no layout, record or proof: a name core lists as live
is the terminal. It needs core answering and a Herd;
without either, the host logs a warning and keeps going. A start from the board runs
with the Herd's directory as its cwd, and that is what places it
([ADR-0033](adr/0033-a-run-started-from-the-home-is-placed-not-asked.md)).

A launch record is a row of `collie_launches` in `host.db`, keyed by Run and operation
(`<operation>.r<n>` past an agent's first), with its place in the Run's launch order, and
written only by the host: by the launch, by the session its harness reports, by a restart on
core, and by the Cleanup sweep. Every reader asks the table, or the host's `launches` request
from another process; the first host imports every `agents/<run>/*.launch.json` and
`agents/<run>/launches` once and leaves the files in place
([ADR-draft-collies-own-records-live-in-the-hosts-database](adr/draft-collies-own-records-live-in-the-hosts-database.md)).

Core agents recover through their recorded relaunch data and harness sessions, as
described in [Agents on core](#agents-on-core). A legacy launch record is historical
evidence, not authority to attach to a replacement terminal or recreate an old layout.
Cleanup and delivery both require current core identity proof.

## Steering ledgers

Two append-only records, both written only by `steering.ts`, both read by deriving state
from their lines rather than by rewriting them:

- `collie_deliveries` in the host's `host.db` — one row per state change of one message to
  one agent, in one ledger per incarnation, written only by the host
  ([ADR-draft-collies-own-records-live-in-the-hosts-database](adr/draft-collies-own-records-live-in-the-hosts-database.md)).
  Other processes read it through the host's `deliveries` and `overridden` requests; the
  first host on a state directory imports every `agents/<incarnation>/deliveries.jsonl` once
  and leaves the files in place. When retention forgets a Task, the ledgers that name only
  its Runs go with it. `reserved` is written **before**
  core is called, so a crash leaves a durable record that something may have been sent;
  `submitted` and `acknowledged` are separate facts and are never collapsed.
  A `reserved` line nobody settled becomes `unknown`, which blocks further deliveries
  about the same work until a human reconciles it. Collie never retries out of `unknown`.
  The one retry is out of `deferred`, core answering that the pane cannot take a prompt
  yet: that proves nothing arrived, so the same id is reserved and sent again
  ([steering](steering.md#the-states-and-why-they-are-kept-apart)).
- `<state>/herd/<herdKey>/budget.jsonl` — a line before every model call and a settlement
  after it: which Run it was for, how long it took, how many bytes it produced and what the
  CLI said it cost. Usage, never a quota: nothing reads it back to refuse or throttle a
  call, and a reservation nobody settled is written down as a failure so the count is
  honest. Lines from before spending caps were dropped carry a `max_usd` that decides
  nothing. The **Herd** is one core session, keyed by the canonical path of its socket,
  never by a directory.

What blocks a second delivery is the **causal key** — the run, the cause and the Intent
version — not the text. Two corrections for one constraint are the same work in different
words, and a nudge and a re-sent prompt are different work in the same words.

## Build and release

The runner is TypeScript compiled by `bun build --compile`, one binary per platform, built
in CI on tag and downloaded from the GitHub release by `install.sh`
([ADR-0001](adr/0001-compiled-runner-fetched-from-release.md)). Workflow and persona
definitions stay plain files in the repo and never require a rebuild.

The build also embeds the release tree, everything an installation reads at runtime
([ADR-draft-an-installation-is-the-release-its-runner-carries](adr/draft-an-installation-is-the-release-its-runner-carries.md)): `package.json`,
`install.sh`, `prepare.sh`, the shipped workflows, personas, prompts, the operator
skill, the notification logo and `release-p256.pub`. `tools/build.ts` stages that list as
one directory and passes it to Bun's compile `assets`, so a compiled runner reads it at
`/$bunfs/root/release`. The build refuses an artifact that does not carry every staged file,
as it refuses one without its native renderer. It also stages the `hc` archive that
`hc-pin.json` names for the target, as `hc/herdr-core.tar.gz` (`bundleHc` in
`tools/hc-release.ts`): fetched from `COLLIE_HC_RELEASES_URL` (upstream's by default), kept in
`node_modules/.cache/collie-hc`, and refused, failing the build, where it does not hash to
the pin or the pin names no `hc` for the target. hc's licence notices travel inside its
binary (`hc --licenses`). `placeRelease` in `src/release.ts` writes the
tree and the runner into `<Collie directory>/release.new` with `placed.json`, each file's
sha256, copies every file of the current `release/` that differs from its own record into
`kept/`, then swaps the two. `placeHc` in `src/hc-install.ts` then installs the carried
`hc` where upstream's installer would, or, where the archive it last placed without a
failure (`<Collie directory>/hc-placed.sha256`) is another, runs `herdr-core update --from` it. In a placed release `install.sh` and `prepare.sh` leave
`bin/collie` as it was placed. `tools/smoke.sh` checks the built runner places its release
at its own version. Its forge check asks the compiled runner for a missing review target
against a temporary checkout: the missing-input response must offer the pull request
served by the fake forge over HTTP. This exercises the lazily loaded provider without
starting a Run.

`install.sh` authenticates that download with `COLLIE_TOKEN` where it is set, and otherwise
borrows the token `glab` or `gh` already holds for the release host — see
[Using Collie](using.md#install). A private project answers an unauthenticated download
with a sign-in page and HTTP 200, so the install checks the first bytes for an ELF or
Mach-O header instead of trusting `curl -f`.

Every release asset is published with two detached signatures beside it
([ADR-0048](adr/0048-collie-is-released-for-macos-on-apple-silicon.md), D3): Ed25519 as
`<asset>.sig`, and ECDSA P-256 over SHA-256 (DER, base64) as `<asset>.p256.sig`. The
release job signs with `tools/sign.ts`, which reads the private keys from the
`COLLIE_SIGNING_KEY` and `COLLIE_SIGNING_KEY_P256` secrets (PKCS#8 PEM). It refuses to run
without either key, and refuses a key that does not match its public key built into
`src/signing.ts`: `release.pub` and `release-p256.pub`. Desktop's onboarding and `collie upgrade`
download a runner through one function, `verifiedRunner` in `src/releases.ts`, which checks
it with `verifyRelease` against `release.pub` before it is used. `install.sh` checks one with
`openssl dgst -sha256 -verify` against `release-p256.pub`, which any OpenSSL or LibreSSL can
do, fetching `<asset>.p256.sig` with the same token as the asset, before it replaces
`bin/collie`. A download that is unsigned, does not match, or whose signature cannot be
fetched is never installed or run, and the runner already there stays. `COLLIE_OPENSSL`
names the `openssl` to use; without one that answers `version`, the download is refused as
unchecked rather than mismatched.
So a Machine without bun can install a release only once it is signed. The check is the
target release's own `install.sh`, so `upgrade --to` or `onboard --to` a release from before
it installs that release's runner unchecked. Rotating a key means changing both its secret and
its public key file, and
releases signed with the old key stop verifying.

### Numbering a branch's ADRs

A new ADR on a branch has no number: it is `docs/adr/draft-<slug>.md`, and text names it
`ADR-draft-<slug>`, whether a document or a test. Two branches open at once
would otherwise both take the next number, and whichever lands second renumbers its ADR and
every reference to it by hand.

Whoever lands the branch numbers its drafts first, from the branch's checkout:

```sh
bun run tools/adr-number.ts            # against origin/HEAD, or master without one
bun run tools/adr-number.ts --base master
```

Each draft takes the next number above the highest on the default branch and on this
branch, in slug order. Every reference to it in the repository follows: the link to
`draft-<slug>.md` becomes `NNNN-<slug>.md` and `ADR-draft-<slug>` becomes `ADR-NNNN`.
It changes only the drafts and the files that name them, and commits nothing; review the
working tree and commit it with the landing. With no drafts left it changes nothing. A
number the default branch already has twice is reported and left as it is.

`test/docs-links.test.ts` fails on a plain-text `ADR-NNNN` or `ADR-draft-<slug>` in the
docs, `src`, `workflows`, `test` or `desktop` that names no ADR file. With `COLLIE_ADR_BASE`
naming the default branch, as in `COLLIE_ADR_BASE=origin/master bun test test/adr-number.test.ts`,
that file also fails on a numbered ADR the default branch does not have; without it, as in CI,
that test is skipped, so the commit that numbers a branch's drafts at landing still passes.

Collie's native desktop is built from the release tag by `desktop-bundle`, which calls
`.github/workflows/rune-bundle.yml` on Linux and macOS. The Rune shell and compiled
TypeScript core share the existing stable identity, `dk.cego.collie.desktop`, and the
existing installer and update artifact names. The installed product is named **Collie**.
`desktop/scripts/bundle.ts` supplies the official brand icons, USTAR update archives,
and metadata the old app's updater accepts, so its next update replaces the webview app in
place. Credentials, saved Machines, conversations and settings keep their existing paths.
See [the cutover decision](adr/0067-collie-replaces-the-webview-desktop-in-place.md).

On macOS the bundle is signed with `COLLIE_DEVELOPER_ID` (ad hoc without one) and
notarised when the Apple credentials are complete. `desktop/scripts/mac-signing.ts` owns
that policy. `tools/verify-mac-app.sh` checks both the built app and the update archive's
app with `codesign --verify --deep --strict`. The release's existing secrets keep their `ELECTROBUN_`
names; the workflow maps them to these variables.

`tools/sign.ts` signs the installers, update manifests, compressed archives and the
decompressed update tar. The one-line installer verifies its signed download; both the
legacy updater and the native updater verify the tar against `release.pub` before it can
replace the installed bundle. Native launches hold an installation lock while verifying
and swapping a staged update. A refused update leaves the existing app runnable.
Machine onboarding verifies its runner before upload and reuse (`desktop/src/bun/onboarding.ts`).
`COLLIE_DESKTOP_RELEASES` can name another release URL, but downloads still require the
release signature. `COLLIE_DESKTOP_GITLAB` and `COLLIE_HELLE_URL` supply test endpoints;
the defaults remain `https://gitlab.cego.dk` and `https://helle.cego.dk`.

`bun run build` compiles beside the binary and renames over it, because replacing a running
runner's own file kills the process executing it. In a git checkout `install.sh` builds from
source rather than fetching a release, because that machine's own source is what a release
is cut from.

## Working on Collie

**Bun 1.4 or newer** — `engines` in `package.json`, `.mise.toml` and the workflows under `.github/` all say
so. The runner is compiled by bun and the tests are `bun:test`, so the version is a
prerequisite rather than a preference.

```sh
bun install
bun run check          # formatting, lint, types, then the full test suite
bun run build          # bin/collie for this platform
bun run smoke          # bin/collie answers --help and returns typed envelopes
```

`bun run build && bun run smoke` is the pairing to run before touching anything on the
release or install path: the build alone does not prove the compiled binary still starts.

Tests live in `test/`, with a fake core and shared fixtures under `test/support/`. Because
`herdr.ts` is the only boundary, an end-to-end test drives the real engine against that
fake.

`check` runs `check:static`, which is formatting, lint, type checking and the generated Rust
types' freshness (`rune-types:check`) in parallel, then tests after all four pass. Keeping those phases separate avoids CPU contention with the subprocess-heavy tests.
The individual scripts in `package.json` still work for focused feedback.

Lint is `oxlint.config.ts`: the `@cloudflare/oxlint-config` preset spread in first, which
brings nkzw's rules and its anti-slop `quality/*` rules, then Effect's correctness,
effect-native and strict presets and landmines' recommended rules. The preset turns off
oxlint's default `correctness` category, so the default rules it does not list are kept by
name at their old `warn`. The vendored anti-slop plugin in `tools/oxlint/anti-slop/` stays
for the six rules the preset has no counterpart for. A preset rule the code cannot pass is
kept off in one of two lists, both re-applied by a last override for every file: `unfit`
holds the ones that misread Effect, each with its reason, and `migrating` the
ones still to fix. Give a preset rule options under the name the preset uses: oxlint
folds `@typescript-eslint/x` and `typescript/x` onto one rule, and the preset's plain
entry wins over options set under the other name. A TypeScript config needs Node.js
22.18 or later to run oxlint; CI's Ubuntu image has it. Effect findings
fail the check, including native collection helpers, synchronous schema decoders,
untyped error channels, and resources started outside their Effect context. `lint:ts`
uses `effect-tsgo oxlint` directly so lint cannot silently lose Effect rules when a
package installation skips the patch hook. Root typechecking also covers `tools/`.

Typechecking runs tsrs, a Rust port of TypeScript 7.1, with `--fast`: it reports what
`tsc` does in a fifth of the time and under half the memory. The Effect language service's
diagnostics are off in `tsconfig.json`, so typechecking needs no Effect plugin; lint
reports them.

An exception names the missing equivalent or compatibility boundary where it applies.
Examples include callback string replacements, synchronous process-exit cleanup,
Ed25519 signing, erased errors from authored workflows, and the public `HostApi.usage()`
method. Numeric schemas require finite values; measurement ratios and interval bounds
retain infinity where the statistical model requires it.

Workflow and cluster modules remain architectural dependencies under ADR-0014, so their unstable-API rule is
disabled. Vendored lint sources and author workflow fixtures keep their separate
toolchains; first-party build scripts and process fixtures are linted.

The suite builds its SSH and Codex protocol fixtures with the runner and forwarding
fixture. A focused source test builds each needed protocol fixture once under its
isolated home. This keeps repeated process starts within their existing test budgets.

Root tests import Desktop modules and libraries, so the root `bun install` installs
Desktop's dependencies too, frozen to `desktop/bun.lock`. After changing Desktop's
dependencies, run `bun install` in `desktop/` first: the root install refuses a stale
Desktop lockfile. CI relies on that one install before its root gate.
CI's `desktop-checks` job checks the core's TypeScript (`cd desktop && bun run typecheck`) and
the Rune workspace's format, clippy and tests; the required CI gate also includes both
native platform bundles.

A test leaves nothing behind. `test/support/hosts.ts`, a preload, gives each test file a
temporary root of its own, `TMPDIR` inside it, and removes it when the file ends. Every
process a test starts carries `COLLIE_TEST_ROOT` naming that root, and every host is told
(`COLLIE_HOST_WATCH_PID`) to live no longer than the test process. After each test, a host
still holding a directory under the root is killed and whatever the test made directly
under the root is removed; either fails the test, naming what it left. After the file, a
process still carrying the marker is killed and fails the file, as does what a `beforeAll`
made and left. A test that failed or timed out is cleaned up the same way, because Bun
does not interrupt a timed-out test's own scope. `bun run test` first removes every
`collie-test-<pid>-*` root whose pid is dead, and kills what still carries its marker, so
a killed suite is cleaned up by the next one; a live pid's root is another suite's and is
left alone.

The root is made on a memory filesystem, `/dev/shm` (`COLLIE_TEST_MEMORY` names another),
while that is writable and has 2 GB free, and under `tmpdir()` otherwise, as on macOS. A
test's hosts commit to SQLite and its fixtures write git objects, and on a disk each of
those waits for an fsync: on vm-mk a baseline shard took 33.6 s on `/dev/shm` against
40.4 s on `/tmp`. The sweep looks in `tmpdir()`, `/tmp` and the memory filesystem. Every
git a test starts runs with `gc.auto=0` and `maintenance.auto=false`, set through
`GIT_CONFIG_*` and the test home's `.gitconfig`: housekeeping in a repository a test is
about to remove is work nobody reads.

The same preload keeps the suite out of the operator's Herd. Before a test file loads,
it removes the operator's Collie directory overrides and every `HERDR_*` key, sets a
scratch HOME, and points `HC_SOCKET` at a nonexistent socket. Tests needing core start
their own fake under `test/support/`; `test/isolation.test.ts` checks that live state and
the human's home do not leak into fixtures.

`bun run test` (`tools/test.ts`) takes the per-user suite lock, then compiles `collie` the
way a release does, and the fakes' forwarder the same way, into `.scratch/test-bin/`, and runs the suite with
`COLLIE_TEST_BINARY` naming the runner and `COLLIE_TEST_FAKE_FORGE` the forge forwarder:
the suite starts well over a thousand hosts and commands, and a bytecode build starts in a fraction of the
time the sources take to load. A fixture's own Config provider carries that binary choice,
the process marker, the watched pid and the test's stop grace into its commands too;
isolating its installation must not lose the suite's process settings. It uses [Bun's process-parallel
runner](https://bun.com/docs/test/parallel) with a fresh global per file, and as many
workers as the Machine has cores free (see [Keeping the suite and a start
fast](#keeping-the-suite-and-a-start-fast)). The lock also covers
builds so a queued suite cannot replace the executables an active suite runs. Tests within
each file stay sequential: fixtures
change environment variables and prototypes, so `--concurrent` is not safe here. The
`test/support/hosts.ts` preload gives each test 30 seconds because process startup
slows down on a busy Machine. In a plain multi-file `bun test`, Bun 1.4.5 resets that
timeout to five seconds after the first file. The Codex chat tests set the same 30 seconds
in their own file because reopening and reading a thread starts several App Servers.
Use `--isolate` to run the preload for each file. For debugging, `bun test
./test/engine.test.ts` runs one file against the sources, without workers.

One whole suite runs at a time on a Machine, per user. `bun run test` takes a lock,
`collie-test-suite-<uid>.lock` in `TMPDIR`, and a second waits its turn: it prints once who
holds the lock — the pid, its command line and when it started — and then, every 30
seconds, how long it has waited (`tools/suite-lock.ts`). Which forms take the lock:

- `bun run check`, `bun run test`, and `bun run test <args>` whose arguments name no
  existing file or directory and no `--changed` — `-t <name>` alone, or a filter that is
  not a path — run the whole suite and take the lock.
- A targeted `bun run test`, one naming an existing file or directory or passing
  `--changed[=<ref>]`, does not (`tools/test-run.ts`). The lock guards the cores and the
  executables in `.scratch/test-bin/`; a run of a few files needs few cores, builds into a
  temporary directory of its own that it removes when it ends, and reads
  `.scratch/test-timings.json` without updating it. One that names a directory, or more
  files than the budget keeps for small runs, needs a suite's cores: it builds and reads
  the timings as a targeted run, but takes the lock and its workers as a whole suite.
- `bun test <file>`, `bun test -t <name>` and `bun run test:live` do not: they run the
  sources directly, and join the budget as a small run (see [Keeping the suite and a start
  fast](#keeping-the-suite-and-a-start-fast)).

`bun tools/suite-bench.ts` is the benchmark harness a [Measurement](cli.md#measure) of the
suite runs: one whole `bun run test`, its output on stderr and its exit code kept, then a
last stdout line of `own_ms` (built plus ran), `queued_ms` (the wait behind another suite or
the budget), `passed` and `failed`. Output without the runner's `test: queued` line or
Bun's summary is an error, never a zero.

### Tests against an installed harness

A handful of tests ask the installed Claude, Codex, OpenCode and Pi whether they still take what
Collie's adapters pass them, Pi's version floor among them. Their answer depends on the
version installed on the machine, so they are never part of `bun run test` or `bun run
check`: `onMachineWith` (`test/support/live.ts`) runs them only where
`COLLIE_LIVE_HARNESSES=1` is set and the harness is on `PATH`, and the suite runner drops
that variable. `bun run test:live` sets it for the files that hold them, and `test/live-tests.test.ts`
fails where a file of them is missing from that script. A harness
that is not installed is skipped even then, so a machine with some of them checks those.

Run them when a change touches a harness adapter — how an agent is launched in
`src/agents.ts` or `src/harness.ts`, or a harness's controls in `src/compactors.ts` — or
compaction in `src/compaction.ts`, and after upgrading a harness.

`bun run tools/tautology-probe.ts` checks the reviewer's wording rather than a harness. It
runs the shipped reviewer, three times by default, over the change in
`tools/tautology-fixture/`, told what a review Run's reviewer is told. It fails unless most
runs raise every Tautology in the fixture's key and none of its honest items
(ADR-draft-a-tautology-proves-nothing). Each run is one full review on a real model, so it is
never part of the suite. Run it when a persona or a review step's instructions change.

Bun records file durations in `.scratch/test-timings.json` and uses them to schedule slow
files first next time. When that file is absent, the runner seeds it from the measured
durations in `tools/test-timings.json`, so a fresh checkout starts its longest files first
too. Bun's merge keeps every file it ever timed, so before a whole suite runs, the runner
drops the entries for test files that no longer exist (`prepareTimings` in
`tools/test-run.ts`); otherwise the report would name a deleted file as the longest. A
targeted run leaves the file alone. Refresh that seed from a successful complete run when
the suite changes substantially.
Missing or stale entries cannot skip a test; deleting the scratch file restores the seed.

CI runs `bun run check` in two halves. The `static` job runs `bun run check:static`
(format check, lint, typecheck and the Rust-types check), then the build, smoke and contract check. The `suite`
job is a matrix of six shards, each running `bun run test --shard=i/6` on a runner of its
own. Bun splits the files by their recorded durations, and no shard restores a timings
cache: each balances on the committed seed alone, so all six split a commit's files
alike, and every file runs in exactly one. The shard count comes from the matrix size.
The required `test` job also needs the Mac runner, Desktop checks and both native bundles.
It runs even when a dependency failed, and fails unless each succeeded.

The native jobs cache Cargo dependencies, keyed by platform, compiler, manifests and lockfile.
Each job keeps its own cache, shared with the same job in the release workflow where applicable.
Workspace crates are rebuilt, and all checks, tests, bundle builds and signing checks still run on cache hits.
Ghostty honors the `ZIG_LOCAL_CACHE_DIR` supplied by CI's Zig setup, so Zig can reuse its
compiled inputs across Cargo profiles and CI runs while still checking them for changes.
Zig uses the runner's tool cache for a stable compiler path; a random installation path
would invalidate cached compilation inputs on the next runner.
No test results or finished release archives are reused.
Linux media bundling resolves package ownership in one `dpkg-query` call for the complete
library closure. A missing owner still fails the bundle, including when the command returns partial results.

`bun run test --shard=2/6` reproduces shard 2 locally. It is a whole suite, so it takes the
suite's lock and share, and agents do not run it. To split as CI did, delete
`.scratch/test-timings.json` first, so the runner starts from the seed, and again after,
since the run leaves only its shard's files in it.

Each shard uploads the timings it updated as the artifact `test-timings-shard-<i>`. Bun
rewrites that file with only the files it ran, so each holds its own shard's durations. To
refresh the seed, download them from the latest three green runs (`gh run download <run-id>
-p 'test-timings-shard-*' -D <dir>/<run-id>`) and run `bun tools/timings-seed.ts
<dir>/*/*/test-timings.json`, which writes each file's mean. One run is not enough: a
runner can be about 20 % faster than its siblings, and a seed copied from one run carries
that into every later split. Bun cuts the path-sorted files into contiguous ranges of equal
seed time, so no seed evens out runners that differ in speed on the day. Quiet-agent tests
use a controlled Effect clock so machine load cannot consume their nudge windows. A test
whose work waits out timers runs under `fastForward` (`test/support/effect.ts`): a test
clock a fiber of its own keeps moving many times faster than the wall's, from the wall's
now. Follow-through tests advance it in 250 ms steps for the forge's five-minute polling
intervals; intervening timers still fire in order and production intervals are unchanged.

Workflow-authoring tests still install real packages and run the real compiler. Their
isolated homes use [Bun's cache preference](https://bun.com/docs/runtime/bunfig#installprefer)
against `.scratch/test-packages/`, so each fixture does not refresh registry metadata.
An uncached package is fetched normally. Bun may hardlink an installed package to the
cache, so a fixture removes the file's directory entry before writing altered bytes. A
regression keeps a hardlinked copy and checks that it stays unchanged. `XDG_CONFIG_HOME` is removed before
tests load so the operator's Bun configuration cannot replace these settings. Neither
package caching nor scheduling data caches test results.

Documentation changes in the same merge request as the behavior it describes. There is no
docs lint to catch a page that fell behind — a stale page is a defect like any other.

### Writing fast tests

Apply every rule below when adding or editing a test.

- **In-process first.** Drive host, board, and RPC behaviour through in-process Effect
  layers (`RpcServer.makeNoSerialization` as in `test/support/watching.ts`, in-process
  `ForgeHttp` / `Runner` stand-ins, and `:memory:` SQLite for single-process tests). Use
  `proves()`, `hosted()`, compiled `collie` CLI, and `forgeOnPath` subprocesses only when
  the test exercises a process boundary (startup, lock ownership, SIGTERM/crash, CLI
  envelopes, `PATH` shims).
- **Virtual time over wall time.** Keep real-time waits under 100 ms. Parameterize delays,
  grace windows, and poll ticks via `Config` (keeping production defaults) or advance
  `TestClock` explicitly with `TestClock.adjust(...)` after observing the `Clock` service
  register the sleep (a lock release or filesystem event can precede timer registration).
  Keep `fastForward` to short-horizon timers; advancing multi-minute virtual sleeps with a
  small fixed tick wakes background pollers thousands of times.
- **Set `messagePoll` in `foundationLayer` tests.** `ShardingConfig` defaults
  `entityMessagePollInterval` to 10 seconds, and shortening `clock.sleep` alone does not
  move `currentTimeMillis`. Pass a short `messagePoll` (e.g. `"20 millis"`) so durable
  workflow sleeps and retries wake immediately.
- **Static setup in `beforeAll`.** Create static fixture trees (fake skills, workflow
  wrappers, HTTP servers, `FakeHc`) once per file in `beforeAll` and reset mutable state
  in `beforeEach`. Keep workflow wrapper directories at a stable path across tests so
  `stagedEntry` reuses its cached generation instead of transpiling and leaking a fresh
  dynamic `import()` per test.
- **Bounded, parallelizable files.** `bun test --parallel` schedules per file, not per
  test. Once a file approaches ~1,500 lines or ~20 s, place new coverage in a sibling
  `test/<feature>-<aspect>.test.ts` file rather than appending to the monolith.
- **Suite boundary.** Keep tests that invoke `cargo` or require native desktop system
  libraries (`gstreamer`, Vulkan) in `test/rune-*.test.ts` (run by `desktop-checks`),
  separate from the default JS `suite`.
- **Completion bar.** Before finishing, run `bun test <file>` on every new or edited test
  file and confirm every test completes quickly (target: well under 1 s per test, under
  ~10 s for the file) and spawns only the processes its subject requires.

### Keeping the suite and a start fast

Each of these, where it crept in, cost the suite minutes or every start a large share of
its time.

- **The suite shares the Machine.** Every `bun run test` takes its workers from one budget
  of test processes per user per Machine
  ([ADR-draft-test-processes-share-one-budget-per-machine](adr/draft-test-processes-share-one-budget-per-machine.md);
  `tools/budget.ts`). The budget is two thirds of the cores, at least 2, and
  `COLLIE_TEST_BUDGET` sets it. A quarter of it, at least 2, is kept for small runs: a
  targeted run of no more files than that, with no directory among them, or `--changed`. A
  targeted run naming a directory or more files is the size of a suite and takes from the
  rest, as a whole suite does, so a small run never waits behind it. A whole suite asks for
  all the rest, so whole suites run one at a time. A targeted run asks
  for 2, and a `--parallel=N` before any `--` asks for N. A run gets no more than its kind's
  share, and says so when it gets fewer than it asked for. On vm-mk that is 12 workers for a
  whole suite out of 16. Each of CI's suite shards sets a budget of 6 on its 4-core runner,
  giving it 4 workers. Two thirds of 4 cores is a budget of 2, and a budget of 4 would still keep
  2 for targeted runs, which never run on a dedicated runner. At 4 workers the suite ran in
  692 s, against 1,003 s at 2. More workers than cores there is unmeasured. Where the rest would be under 2, as on two or three cores, every
  run takes from the whole budget in turn. A run is admitted as soon as its share has the
  workers it asks for free, whatever waits before it; arrival order decides only between
  runs that do not fit, and an earlier one that fits once workers free up is never
  overtaken. A run asking for many workers can so wait behind a stream of smaller ones.
  A wait names who it is behind once, then says every 30 s how long it has waited. The store
  is `collie-test-budget-<uid>` under the temporary directory, changed under
  `src/lock.ts`'s lock. A hold names its runner and the `bun test` it started, and it is
  reclaimed only once both are gone, each known by pid and start time. An interrupted run
  gives back what it held. A whole suite admitted by the budget also takes the old
  `collie-test-suite-<uid>.lock`, so a checkout from before the budget still takes turns
  with it. The `bun test` a run starts is told its hold in `COLLIE_TEST_HOLD`. A run ends
  with a report: seconds queued, built and run; workers and budget; for a whole suite, the
  longest file, its share of the run, and the per-file time summed from the updated timings;
  the processes started; and `/proc/pressure/cpu`'s `some avg60` and the 1-minute load at
  admission and at the end. Where there is no `/proc/pressure`, as on macOS, the pressure is
  not available. This replaces #135's one-second idle sample, which picked one worker per
  idle core and so oversubscribed the Machine whenever the moment after the builds was idle.

  A bare `bun test`, one `bun run test` did not start, joins the same budget as a small run
  (`test/support/budget-preload.ts`). Three things Bun 1.4.4 does decide how:
  - under `--parallel` with more than one file, only the `--test-worker` processes run the
    preload, never the coordinator; a run of one file stays in one process, which runs it
    once;
  - a top-level `await` in the preload delays the first test and counts against no test's
    timeout;
  - `--isolate`, which every worker runs with, runs the preload and its `afterAll` again for
    each file, and resets `process.env` between files.

  So each run of the preload takes one worker from the reserve, in turn with the other small
  runs, and gives it back when its files end: once per file in a worker, once for a whole
  plain `bun test`. A worker holds nothing between files, so the reserve goes round in turn.
  A wait says whom it is behind and how long it has waited, as a run of `bun run test`
  does, and an admission says how long it queued and how many of their workers small runs
  then hold. One that dies is reclaimed like any other hold. The preload runs before
  `hosts.ts` points `TMPDIR` at the file's own root, so it finds the same store as
  `bun run test`. A process with `COLLIE_TEST_HOLD` set already runs on a hold, and takes
  nothing.

- **A test starts a process.** Each start costs the Machine, and an endpoint sensor more
  again. `bun run test` sets `COLLIE_TEST_STARTS` to a fresh file, and the compiled
  `collie` and each call of the fake forge append a line naming themselves
  and what they were asked, such as `collie host` (`src/starts.ts`);
  a fake's line is written by the test process that answers it. Before each test the
  preload sets `COLLIE_TEST_FILE` to the file running, every process the test starts
  inherits it, and each line ends with a tab and that file. The suite ends with
  `test: <N> processes started` and the ten largest sources, then the ten files that
  started the most, each with its three largest sources. The count leaves out what never
  reaches those entry points: `collie` running as bun under `BUN_BE_BUN`,
  real `git`, `ps` and `sleep`, the `sh` shims and stubs, and the fake `ssh` and the
  master it keeps. Core uses a persistent socket rather than an executable per request.
  A board build reuses the agent listing until a core event invalidates it, and a core
  event that leaves the roster as it was builds nothing: a change of an agent's pane id, name,
  status or cwd rebuilds, and so does a change in the roster's order. A Run's record uses the board's listing; `run show` requests a fresh
  listing, which also becomes the board's. Historical measurements below predate the
  core-only migration.
  The board's one timer fires at the earliest `due` among its kept cards, the next time
  one shows is due to change: a Finished card's archiving, a running check passing its usual
  time, a Flow Step passing twice its usual, a quiet line, a proposal expiring. A core roster
  that could not be read is a deadline on the same timer, not a timer of its own; a roster a core event failed to read rearms it, since that event builds nothing. With the Run model off, the timer fires at the earliest such time the
  last build found. It requests a board refresh without advancing its write coverage. Readers
  wait for writes the host has seen, while an idle timer refresh can finish in the
  background. A write during that refresh still requires a subsequent covering build.
  The board is read from the host's Run model (`src/run-model.ts`,
  [ADR-draft-a-runs-record-is-read-from-its-hosts-run-model](adr/draft-a-runs-record-is-read-from-its-hosts-run-model.md)).
  It keeps each Run's disk inputs in memory, and a change dirties only the Runs it names:
  host writes before and after the write; a path another process wrote and told the host
  of through the front door's `wrote`; an agent's turn starting or ending, which reads its
  Run's directories again. host.db has one writer, the host's main connection, which checks
  share; the board reads no `PRAGMA data_version`, and a row another process wrote is not seen
  by it. The writer reads its version when it links the door, before a held Run's kept read and
  in `Registered.all`, and publishes each read to the door, whose kept answers all drop only
  when that published version moves.
  Nothing is watched
  ([ADR-draft-the-board-is-a-projection-of-facts-the-host-syncs](adr/draft-the-board-is-a-projection-of-facts-the-host-syncs.md)).
  A read overtaken by invalidation retries. A missing file is kept as its error's data, not
  as the error, since every live `Error` slows each collection of the heap. Engine status
  and clock-derived
  fields remain live. Each change to a Run takes the next number of the host's one sequence,
  and each board item carries the highest of its Runs' as its revision. `run_model: false`
  restores the from-disk build at the next host start; the model is then never filled. The
  Run views `run show` and the `runs` RPC answer still read from disk. The `runs` RPC
  answers one scope (Live, a Task, a Run's children, descendants or relations, or named
  Runs), each read through an index on `collie_runs`; none answers every Run. The board is
  built from the Runs of Live Tasks. The merge watch reads Live Tasks' rows: their cards in
  `collie_cards` (the latest board's when `run_model` is off) and the Live Runs; it runs on
  the forge's clock and at once on a publish; a publish's nudge waits, up to a minute, for the
  card that shows its merge request, and the card's write wakes the watch. A round reads and
  writes only its Live merge requests' rows in `collie_merge_requests`. Cleanup's worktree settling judges only Live
  Runs against the latest board's cards. Neither builds a board; the other sweepers still read
  every Run inside the host. `collie run list`
  asks the `runPage` RPC, which pages the Runs of the latest board built, or with `--all`
  or a finished state pages `collie_runs` by its `(admitted, run)` index; its `cursor` is
  the model's epoch and highest revision, and `--since` returns each Run whose facts or
  files moved past it, so a restart's new epoch makes an older token `stale_cursor`;
  the Flow that `run show` and `collie_run` carry is the record's, below.
- **The board is a projection** (`src/card-rows.ts`,
  [ADR-draft-the-board-is-a-projection-of-facts-the-host-syncs](adr/draft-the-board-is-a-projection-of-facts-the-host-syncs.md)).
  Each Task's card is a row in `collie_cards` with the digest of what it was derived from.
  A host's first Snapshot is those rows, `confirmed: false`, which the door thread answers
  from its own read-only connection until the engine serves; the first pass confirms each
  whose digest still holds and sends an Upsert for the rest, and `host.log` says how many
  it confirmed. A card's derivation reads only the Run model and rows the syncers keep:
  the Merge watch's `collie_merge_requests` and forge logins, git sync's `collie_branches`
  (`src/branches.ts`), `collie_module_revisions` and `collie_connections`. Each syncer is a
  side job (`src/side-jobs.ts`), with a 5-minute backstop for what changed outside Collie.
  `bench/board-reads/first.ts` times host start to first Snapshot on a snapshot copy.
- **The host's clocks** ([ADR-draft-the-host-works-only-when-asked-or-told](adr/draft-the-host-works-only-when-asked-or-told.md)
  D14). `collie/no-host-clock` fails lint on a clock in host code outside a syncer module:
  `Schedule.spaced`, `Schedule.fixed`, `Stream.tick`, `setInterval`, `Effect.repeat` with a
  schedule, `Effect.retry`, `Effect.repeat`, `Stream.repeat` or `Stream.retry` driven by a
  delayed Schedule, a sleep in a loop or in an `Effect.whileLoop`'s body, and a
  `timeoutOption` in a loop whose duration does not count down. The clocks the host keeps, each in the syncer of what it
  waits on:
  - core (`src/syncers/core.ts`): subscribing to core's events again, at once and then from
    100 ms doubling to 30 s while core cannot be reached, and starting the Home's chat
    terminal again after a refused start, from 1 s doubling to 5 minutes;
  - peers (`src/peers.ts`, `src/syncers/peers.ts`): the silence check, every 5 s while a
    control link is open, which ends a link heard from for none of 15 s; the 15 s beat; the
    user directory's 5-minute backstop; and a report or notice owed to a linked peer, offered
    again every 5 s until its host answers;
  - reports (`src/syncers/reports.ts`): a reported Run's closure that failed, tried again from
    1 s doubling to 5 minutes, or at once when core's roster moves;
  - the forge, git, workflow modules, usage, outages, harnesses, processes, Connections'
    renewal and health sweep, and the host's output, each under `src/syncers/`;
  - the board's one timer, for the earliest card `due`.
- **A card is its face** (`src/card-face.ts`). The `faces` stream sends each card as
  its face shows it: `latestReport` holds only what the card draws of its latest report
  (summary, blocker, next action, readiness, the title and address of a ready report,
  where a retry reads),
  in place of `narratives`, and a running Check comes without its log path or last lines.
  The rest is read when a client opens it: `cardDetail` answers a Task's reports and its
  Check's log and tail with a revision of them, and `Unchanged` when asked with the
  revision it holds. `capabilities` says what the host serves, so a client asks it
  instead of subscribing to the board for the `artefacts` flag; the door thread answers
  it, so asking first does not hold a client's first board until the engine serves. All three are additive
  under ADR-0038 D5 and leave `PROTOCOL` as it is: `identity` says `faces: true`, and
  Desktop then follows `faces` and reads `cardDetail` as it opens a card's record (its
  Facts list the reports and Check tail), and each time an open Check dialog's check moves.
  Open report opens the address the face carries; only a face from a host before that
  address resolves its report through `cardDetail`.
  `board` still sends a previous-version client every card whole; a publication
  prepares its cards (the whole form reads each Check's tail) only while a reader
  follows it, so a host with no such client reads no tail.
- **A Run's record is read from the model** (`src/record.ts`, D3 to D5 of that ADR). It
  reads only the Runs its Task's rows name (`related` in `src/engine.ts`): the Task's, their
  parents and children, Runs they asked for, and the Runs sharing its plan. A `runDetail`
  request with `parts` is sent the Flow first, at a revision, with `pending` naming the parts
  still coming: `texts` (review and plan), `diff`, `mr` and `tail`. Each part then arrives in
  a frame of its own, and the frame with `pending` empty is stamped with the record's
  revision. A record that moved while none of its Runs did, as a merge request or an agent
  moves it, moves its own Run. After that a frame is sent only when a write the host saw
  changes what the record carries. A minute count is sent
  as a `clock` beside a `said` left empty, and the front door says it (`timedFlow` in
  `src/flow-timing.ts`). A going Run's diff is taken again for every frame, so an edit not yet committed shows; a
  settled Run's is kept until its checkout's git directories move. A request with `held` at the current epoch and revision is answered
  `Unchanged`; any other is sent the record. `act` and `control` take the revision an act
  was `shown` at, and refuse one whose Step has finished since that revision with `StaleAct` (a Step a record
  shows going again finishes anew; one already finished when shown is not stale), which the CLI
  says as `invalid_state`; each act's result carries the Run's revision after it, which the
  caller's next frame is at least. A request without `parts` is sent whole records, their
  minutes said, on every change, as an older Desktop expects.
  The native view keeps records subscribed after they close (`desktop/board/src/record.rs`
  owns their lifetime): the open one, the last 8 opened and a
  card pointed at for 150 ms, at most 16 MB of frames as Desktop weighs them, the least
  recently opened going first and never the open one. A kept record opened again has its
  frame as it mounts. Desktop's main process holds a record's host subscription for as long
  as the view does (`desktop/src/bun/records.ts`). Its door gone, a record is sent with the
  time its host last confirmed it, and the record says so and takes no action, until the
  next door answers its `held` revision with `Unchanged` or a frame. A host that ends a
  record its door still serves leaves it current.
  A host's `collie_run` answer uses one local Run listing for its facts and Flow, with
  local offers and the same write-covered readiness as `progress`. Flow relationship
  indexes, installation identity and usual Step times are shared across a board build.
- **Records are read on the host's door thread**
  ([ADR-draft-the-host-reads-records-on-a-thread-of-its-own](adr/draft-the-host-reads-records-on-a-thread-of-its-own.md)).
  `src/door.ts` is a Bun Worker. It owns `host.sock` and answers `identity` and `runDetail`
  itself, on a heap and a loop of its own. It passes every other frame to the engine on the
  main thread, by its connection, so the engine's collections and Steps never hold a record
  back. The door keeps a second Run model:
  - Its revisions come from the same counter in shared memory as the engine's.
  - It forgets what the engine's model invalidates.
  - It takes each Run the engine listed, with the revision its view was read at, and the
    offers the engine's board read since the last listing (a plan ready to implement's).
  - It asks the engine (`doorFeedLayer` in `src/host.ts`) when a record's Runs are older than
    their revision, or still going, when a record's Run has a merge request, or for the
    offers of a Run the board has not read.
  - A store write moves the revision of the Runs it names.
  - A held Run's facts, controls and journal lines it keeps are dropped by that Run's revision
    moving, and all of them when the engine's writer connection sees another connection's
    commit: the engine publishes that connection's `PRAGMA data_version` in shared memory when
    it links the door and each time it reads it after, so a host commit drops only the Runs it
    moved.
  - A Step a record first showed finished is told to the engine, which judges acts.
  - At its first listing it reads the first ten Runs' records, for its JIT, and the engine
    logs how long that took ("the door has read 10 records to warm it").
- **Interactive reads come first** (D6 of that ADR). The board keeps each Task's card with the
  key it was derived from (`KeptCards` in `src/board.ts`): its Runs' revisions, markers,
  agents, pending work and merge request states. A build is told what moved since the last
  one: the Runs and Tasks the model's writers name, a merge request the forge syncer wrote, a
  branch the git syncer read, a checkout's Connection reading and a module directory's
  revision (`FactWrites` in `src/store-writes.ts`), and the check markers and watches it
  reads itself. The moved names are routed through an index of the names each card reads to
  the cards that hold them, and only those cards' Runs are looked up by id in the Run model and
  grouped: the listing is not read, and a card none of whose names moved, or whose time to change
  has not come, stands as kept, neither regrouped nor its inputs read. Cards come due from a
  queue ordered by time, not a pass over every card, and a card taken from it stays due until
  a build redraws it, so a build that fails leaves it for the next. A name no kept card reads
  any more leaves the index. The host reads only the named Runs, from the store's Live rows,
  which the store keeps by Run and by card and updates by the cards a write touched, and what it
  finds moved belongs to that build rather than the next. A Run that joins or leaves the Live
  Runs, as an archive or a revive makes it, names itself. The door is told what every build
  since its last listing moved, since the board stream may skip one, with the Runs and the order
  committed together in the step that observed them, so a listing running meanwhile cannot leave
  it facts from one and order from another.

  A Run starting or ending a check names every Run with a running check, whose cards
  count the others; a module revision moves only the cards whose Runs work under that project, and a
  user or shipped one moves every card. Clearing one engine address moves only that Run. A
  build derives a card that does not stand, counted as a derivation whether or not its key
  moved, so a write derives one card and a quiet host none. A running check's elapsed time is a
  time the client renders, like an age. Cards carry absolute times (`said`, `started`) and each client renders ages from
  them. The engine has no sweep: each write it makes is counted by `EngineTouches`, which tells
  the Run model and re-views that Run for whoever watches it. The Run views are kept the same way once their execution has finished (`KeptViews`
  in `src/engine.ts`). A pass over many Runs (the model's fill, a board re-derive, the
  `tendQuestions`, Cleanup) takes `Foreground`'s `boundary` before each Run
  (`src/foreground.ts`). Every front-door answer runs under `serve`, a stream until its
  first value, termination or 250 ms. Every boundary holds its pass for at most 250 ms while a
  request holds its lease. Physical file I/O temporarily releases that request's hold while
  retaining its scheduler priority and original deadline. Only live leases restore their holds.
  The host runs on `TurnScheduler` (`src/turns.ts`), which ends a turn of the event
  loop once its fibers have run for 8 ms. A fiber under `serve` queues its tasks ahead of
  every other fiber's, and the others yield while one waits, so a Run start's work steps
  aside for a read at its next yield. Cleanup's sweepers judge and remove through the
  model's reading (`sweepingWith` in `src/cleanup.ts`), so a sweep reads from disk no Run
  file the board has not, beyond those it removes. A record takes core's agents as the board
  last read them, rather than waiting on a read in flight. What lag is left is
  JavaScriptCore's Eden collections, 11 to 27 ms each about once a second at a ~100 MB heap;
  the ADR says why no worker thread was built.

- **A test waits for a state.** It waits with `until` (`test/support/host.ts`) for what it
  needs: a run `suspended`, a file written, a pane gone. Real IO takes the time it takes,
  and a fixed sleep is too long on an idle machine and too short on a busy one. For timers
  and `TestClock`, see [Writing fast tests](#writing-fast-tests).
- **A test starts the build.** A helper that starts `collie` or its host runs
  `COLLIE_TEST_BINARY` when it is set, as `test/support/host.ts` does, and the sources only
  without it. A start from source is most of a second of CPU, and the suite makes over a
  thousand.
- **A host is stopped while its run waits.** Production has a five-second stop grace;
  fixture hosts use 500 ms. Cleanup waits for process exit as well as lock release: a
  host can give back its lock before its final write finishes.
  On Linux, fixture cleanup also checks process markers under `/proc`, so a child left
  by its host cannot recreate a directory after the fixture removes it.
- **A fixture runs a command.** `test/support/command.ts` uses asynchronous `Bun.spawn`,
  drains stdout and stderr together, and closes the process group when its scope ends.
  A nonzero exit remains visible; an interrupted fixture cannot leave its child running.
  The fake forge's executable is a forwarder, compiled once and named by
  `COLLIE_TEST_FAKE_FORGE`. The test process answers each
  call with the fake's core, under the caller's environment and with only filesystem, path
  and that environment as Config, so it keeps the same state, model, call log and exit
  codes. An isolated world's environment carries that executable through its Config
  provider. A focused `bun test` still runs the forwarder's source with this process's Bun
  executable, without needing `bun` on the fixture's PATH.
- **A test can go red.** Break `src/` the way its name says and watch it fail before relying
  on it. A test that cannot fail, or whose every failure another test already has, is
  deleted.
- **A run is one baseline scenario.** Each scenario runs in one of `SHARES` shares, a hash
  of its name, and each share is two files: `baseline-NN` as shipped and
  `baseline-unrelated-NN` under unrelated ids. Handing all of them to a serial
  `bun test -t` took 8–11 minutes for one scenario (#233). `bun run scenario "<pattern>"`
  (`tools/scenario.ts`) matches the pattern as `-t` does, against each pass's full test
  names, and runs only the files holding a match through `bun run test`, with
  `--parallel=<files>`. A pattern matching no scenario runs nothing and exits non-zero. For
  more than a few other files, run `bun test --parallel=N <files>`.
- **A prompt's golden is regenerated, never hand-edited.** The plain ticket's build prompt is
  a contract: the "a plan chained into implement writes a speed-up" scenario compares it
  exactly with `test/fixtures/plain-ticket-build.prompt.txt`. Where the rendered prompt
  differs, the scenario fails naming the golden, the first line that differs, and the
  command that regenerates it. After changing the build prompt (`workflows/implement.md`,
  or what renders into it) on purpose, run `bun run prompt-golden:write`, which runs the
  scenario and writes the prompt it rendered to the golden, and review the golden's diff
  with the change. `bun run prompt-golden:check` runs the same scenario and fails on
  drift (`tools/prompt-golden.ts`).
- **A test is flaky.** Measure it with `bun test --rerun-each N <file>`, narrowed with
  `-t "<name>"`, run through `collie verify` under the Machine's own load. Each run of the
  file gets a fresh root, `TMPDIR`, `HOME` and marker from the preload, and is checked and
  cleaned as a single run is. Never add load to provoke it: no busy loops, no stress tools,
  and no script that starts processes of its own. A builder's own loop for #130 left 16
  busy loops orphaned on the Machine.
- **An installed harness creates temporary files.** Give a server probe a scoped
  `TMPDIR`, including its extracted native libraries, and wait for the server to exit
  before removing it.
- **A front door loads what it runs.** `src/main.ts` imports each front door with
  `import()` once it knows which one runs, and `src/` imports `@effect/platform-bun` and
  `effect/http` by module rather than through their index. `test/startup.test.ts`
  holds the first and keeps the engine and the board out of the compaction helper; lint
  holds the second.

### Measuring a record open

The native app's Settings has **Record timing** (off by default), which appends view and
core marks to `record-timing.log` in the existing desktop state directory, one JSON line
each. `bench/record-open/summarize.ts` summarises those logs; `desktop/README.md` describes
the workflow. `bench/desktop-start/run.ts --rune` measures a native bundle's start against
the same isolated host fixture. `bench/record-open/` holds the fixture, statistics,
comparison and log analysis; browser measurements taken before the native app are not
measurements of it.

### Measuring what History costs the host

`bench/history-size/` measures the host with a fixed Live board and growing History
([ADR-draft-the-host-works-only-when-asked-or-told](adr/draft-the-host-works-only-when-asked-or-told.md) D15):

```sh
bun bench/history-size/prepare.ts
bun bench/history-size/run.ts --history 10000
```

`prepare.ts` builds `bin/collie` when the tree moved and seeds one state directory per size
(1,000 and 10,000, or the sizes given as arguments, such as `prepare.ts 1000`),
kept under `.scratch/history-size/` until the tree or the bench changes. Each holds 20 Live
Tasks, five each of Needs you, Waiting on you with a merge request, Working with a fake agent
and Finished and Unseen, seeded through a real host on the suite's fake core with refusing
forge and harness commands. Its History is one Task of two Runs, an agent's and its child's,
with journals, deliveries, a launch and an artefact, moved a month back and copied in SQL to
the size asked. A state directory keeps absolute paths, so a sample runs where its fixture was
seeded, in a short directory under `TMPDIR`.

`run.ts` copies the fixture, starts the binary on it with `COLLIE_COSTS_FILE` set, waits for
its first board, then plays the same 60 s workload every time: agent turns ending and starting
every 10 s, a question asked at 15 s and answered once the asked Run is waiting on it, a check at 30 s, a steer at 35 s, a
`wrote` notice at 40 s, a board and a Desktop-shaped subscriber, and `run list` and
`run show` every 5 s. Then nothing happens for 30 s. Its last line is one JSON object:
`host_cpu_ms` and `idle_cpu_ms` (the host's utime and stime over the workload and the quiet),
`build_p99_ms` (whole-board builds that ended during the workload and the quiet, and those still
running at its end at the time they had taken), `first_board_ms` (spawn to first Snapshot), `rows_read`, `derivations`,
`cards_derived` (the distinct Tasks the host derived a card for since it started),
`rss_kb`, `wakeups` (timer firings with a delay during the quiet, except the syncers' own:
each clock under `src/syncers/`, and peers) and `board_mismatches`, the cards the
bench seeded and played that the host's board disagrees with once it has filled and in a
fresh board read at the pinned end of the quiet. A subscriber whose socket a slow host drops
subscribes again; one that gives up, a board that cannot be read, or an asked Run that is not
answered and complete by the workload's end, counts in `harness_losses` and never in
`board_mismatches`, and the final board is then not compared. The workload and the quiet are timed from the
workload's start, however long the host takes to answer. A mismatch is a reading, so a
Measurement keeps it; a workload step that failed, or whose reply says its work was not done,
or a harness loss, exits 1. The host keeps those counters only under
`COLLIE_COSTS_FILE`, in a file beside it that the bench maps and reads at each window's end
however busy the host is, and writes its board builds' start and end times on `SIGUSR2`
once the quiet is over (`src/costs.ts`). The same file counts the files the host reads through
its file system service (read whole, opened for reading as a handle or a stream, or each
file a copy reads from), the commands its process spawner starts, and each
[Moved fact](../CONTEXT.md) by kind where it is announced: a delivery queued, an agent's turn,
start, end, or status that changed (a status core reports again unchanged is none), a `wrote`
notice a harness hook sent, and a decision closed. A counter file an older release kept with fewer counters is grown in place.

The baseline the host's next Changes are measured against, on vm-mk with 1.1.0's host
architecture, 1 December 2026:

| History | host_cpu_ms | idle_cpu_ms | build_p99_ms | first_board_ms | rows_read | derivations |  rss_kb | wakeups | board_mismatches |
| ------: | ----------: | ----------: | -----------: | -------------: | --------: | ----------: | ------: | ------: | ---------------: |
|   1,000 |      54,840 |      14,560 |        2,081 |            492 |   610,869 |       4,265 | 418,804 |   1,320 |                0 |
|  10,000 |      85,830 |      39,700 |       40,173 |            512 |   477,995 |       5,919 | 783,348 |   1,424 |                0 |

At 10,000 four whole-board builds fell in the 90 s (16.9 s, 40.2 s, 4.3 s and 0.06 s, one
still running at the end counted until it), against 1,000's sixty, so it read fewer rows
because it got less done. Its idle CPU is three
times 1,000's and its memory nearly twice.

#### The History-size gate

`bun bench/history-size/gate.ts` runs `prepare.ts`, then one sample at 1,000 and one at 10,000.
It exits 1 when a cost grows with History: `host_cpu_ms`, `rows_read`, `cards_derived` or
`first_board_ms` at 10,000 above 1,000's by more than 10 % plus a floor (1,500 ms, 200 rows, 20
cards and 150 ms). The floor keeps a small number's noise from counting as growth. `derivations`
is reported but not judged: the same cards are derived again more or less often as the workload's
moves coalesce into builds, so one CI run read 119 and 154 at the two sizes, and 126 and 116 in
its `--plant` samples, whose planted read derives nothing. It also
exits 1 when either sample has a board mismatch or a wake-up in the quiet. A sample that cannot be
taken exits 2. Its last line is `{ small, large, failures }`.

`--plant` starts both hosts with `COLLIE_COSTS_PLANT_HISTORY=true`, under which each board build
also reads every Run in `host.db` (`src/costs.ts`). The gate must fail on that, which shows it
can see a cost that grows with History.

### Measuring what live Runs cost the host

`bench/live-runs/` measures the host's cost per [Moved fact](../CONTEXT.md) as the number of live
Runs grows
([ADR-draft-a-moved-fact-costs-the-same-at-any-number-of-live-runs](adr/draft-a-moved-fact-costs-the-same-at-any-number-of-live-runs.md) D5):

```sh
bun bench/live-runs/run.ts --live 20
bun bench/live-runs/gate.ts
```

`run.ts` builds `bin/collie` when the tree moved, as the History-size bench does, and seeds a
fresh state directory each time, in a short directory under `TMPDIR`, on the same fake core and
refusing forge and harness commands. Its History is two finished Runs copied to 20 and moved a
month back. Each of the `--live` Tasks is one Run of `bench-pair` on a branch of its own (a
worktree of the bench's project), with two fake agents working. It then plays one 60 s
workload whose share per live Run is the same at any size, each Run's share starting at its own
offset in the first 10 s: each agent's turn ends and starts again, the first agent asks a
question through the Claude `AskUserQuestion` hook and it is answered, a `collie verify` runs
`true` on the Run, and a commit lands on its branch. A board and a Desktop-shaped subscriber
follow throughout, and a fresh board subscriber opens at 25 s and 50 s. Its last line is one
JSON object:

- `live`: the live Tasks; `moved_facts`: the Moved facts the host counted over the workload.
- `files_read`, `commands_spawned`, `rows_read` and `derivations`: the files the host read,
  the commands it spawned, the rows it read and the cards it derived over the workload (the
  counters of `src/costs.ts`); `files_read_per_fact`, `commands_per_fact`, `rows_per_fact`
  and `derivations_per_fact`: each divided by `moved_facts`.
- `host_cpu_ms_per_live_run`: the host's utime and stime over the workload, over `live`.
- `board_build_p50_ms`, `board_build_p90_ms` and `board_build_p99_ms`: whole-board builds in
  the workload, as the History-size bench times them.
- `faces_first_ms`: the median of the fresh subscribers' waits for their first board.
- `verify_first_ms`: the median of the `verify` streams' waits for their first value.
- `git_sync_round_ms`: the 90th percentile of Git sync rounds that fingerprinted or read a branch.
- `board_mismatches`: the live cards whose section, Unseen mark or merge request differ from
  the seeded world, on the board after seeding and at the workload's end. The readings at the
  end wait, up to 30 s, until the Moved-fact count holds for a second and the board the
  workload's own subscriber holds is as seeded: the agent events an answer causes land after
  the bench's own step has ended. The wait opens no subscriber of its own, so it adds no board
  request to the counts.
- In the workload it also times the RPCs a person waits on, each as the client sees it:
  `task_runs_p50_ms` and `task_runs_p90_ms` over six `taskRuns` asked together for six
  distinct Tasks (a finished Task seeded beside the live ones, then live ones) at 14, 26 and 44 s, where a Task not found
  fails the sample; `control_p50_ms` and `control_p90_ms` over a hold and a release of the
  first live Run at 20 s; `cleanup_listing_first_ms` and `cleanup_listing_second_ms`, a
  `cleanup` listing taken twice in a row at 33 s, and a `taskRuns` sent once the first listing
  is dispatched: `task_runs_during_cleanup_sent_ms` and `task_runs_during_cleanup_answered_ms`
  say when it was sent and answered after that dispatch, `task_runs_overlapped_cleanup` whether
  it answered before the listing did, and `task_runs_during_cleanup_ms` is its wait when it
  did. Three pairs are always taken, so every sample sends the host the same listings and
  reads whatever their answers' order; the first pair that overlapped is kept, `cleanup_tries`
  is its place among the three, and a sample with no overlapping pair fails as incomplete. No
  listing has to be slow, `cleanup_listing_first_ms` is the kept pair's listing and
  `cleanup_listing_second_ms` one more listing after the three pairs;
  and at 52 s `start_p50_ms` and `start_p90_ms` over one start of a further `bench-pair` Task,
  and `resume_p50_ms` and `resume_p90_ms` over that Run stopped and resumed, after which it is
  stopped again so the profiles see only the live Tasks. That Task is left out of the final board
  check. With one start and one resume a sample, their percentiles come from several samples.
  A hold, release, stop or resume the host did not apply, or that left an agent running, fails
  the sample.

`--profile <dir>` then, after the workload and only while exactly `--live` Tasks are working, profiles the host while each of those waits repeats for 20 s (a repeat that fails, or a control not applied, fails the sample), and
writes each `collie host profile` answer, statements included, to
`<dir>/live<N>-<wait>.json`. Those repeats are not timed, except one more profiled wait, `sweep`:
a `sweep` asked of the host with six `taskRuns` sent 50 ms after it, whose `taskRunsDuring`
lists each round's wait and whether the sweep was still running when they answered.

A workload step that failed or took more than 90 s is printed and exits 1, as is a sample that
did not settle within those 30 s or counted no Moved fact or timed no board build, Git sync round,
fresh board, `verify` value or one of the RPC waits above:
missing evidence is never a cost of zero.

`gate.ts` takes one sample at 5 and one at 20 and fails when a per-fact count at 20 is above
5's by more than 10 % plus a floor (1 file, 0.25 commands, 20 rows and 0.5 derivations per
fact, compared exactly from the counts and `moved_facts`), or when either sample counted no Moved fact or has a board mismatch.
The timings are reported, not judged. A
sample that cannot be taken exits 2, and its last line is `{ small, large, failures }`.
`--report` prints the same judgement and exits 0 whatever it found: today's host fails the
strict gate, so it is how the bench is read until the passes it measures have moved.
`--plant` starts both hosts with `COLLIE_COSTS_PLANT_LIVE=true`, under which each Moved fact
also reads every file of every agent's control directory (`src/costs.ts`). The strict gate
must fail on that, which shows it can see a pass that walks every live agent.

A [Measurement](cli.md#measure) of `run.ts --live 20` needs 15 `samples` and an `absolute` on
each timing and on two counts to hold its guardrails between identical trees (#740): with 6
samples and only percents, the base against itself read `board_build_p90_ms` 2.0× and 1.36×
and left `derivations_per_fact` inconclusive. One sample's board build p90 runs from 160 to
1100 ms on the same tree, while a single build on a quiet host takes about 10 ms: the p90 is
time a build waits behind the host's other work, and so moves with the Machine's load. The
absolutes, each the slack within which 15 samples of one tree agree:

| Metric                 | `absolute` |
| ---------------------- | ---------- |
| `board_build_p90_ms`   | 450        |
| `verify_first_ms`      | 600        |
| `faces_first_ms`       | 6          |
| `derivations_per_fact` | 0.12       |
| `rows_per_fact`        | 30         |

`files_read_per_fact`, `commands_per_fact` and `host_cpu_ms_per_live_run` hold within a 5 %
tolerance, and `board_mismatches` is `exact`. A gain on a timing therefore has to move its
median by more than its absolute.

The 450 ms absolute is only for `board_build_p90_ms` as a guardrail: as a primary it would
hide every gain, since a base median can be under 450 ms (307 ms on ad48edd5). A plan that
must show a gain on it takes 20 `samples` and gives it a `threshold` of 60 and a
`tolerance` of 150 instead of an absolute, which scale with the base: in resampled
identical-tree comparisons that reads no-change about 95 % of the time, and a gain whenever
the candidate's p90 is a fifth of the base's (about half the time at 40 %).

### Test-suite measurements, 26 October 2026

Measured on vm-mk (24 cores, Bun 1.4.4) on ef9b4555, under the Machine budget of 16 with 4
kept for small runs
([ADR-draft-test-processes-share-one-budget-per-machine](adr/draft-test-processes-share-one-budget-per-machine.md)).
Each experiment started only once `/proc/pressure/cpu`'s `some avg60` was under 10 %, and
none ran beside another. None had to be abandoned for pressure over 50 % for two minutes.
Each suite ran through `collie verify`; the logs are run-a0ff8856.implement's
`09-*` verifications, and the driver and its samples are that Run's
`handoffs/09-measure/`. Every suite had 4,633 tests in 314 files. The base, 5a479a85, took
753 s at 12 workers, with one file at 739 s.

**Workers.** One whole suite at each worker count, one after another
(`bun run test --parallel=N`; 16 with `COLLIE_TEST_BUDGET=21`):

| Workers | Including builds |     Ran | Summed test time | Per test | Tests per second | Ran ÷ (summed ÷ workers) |
| ------: | ---------------: | ------: | ---------------: | -------: | ---------------: | -----------------------: |
|       4 |          911.5 s | 900.8 s |          3,602 s |   0.78 s |             5.13 |                     1.00 |
|       8 |          574.4 s | 563.7 s |          4,409 s |   0.95 s |             8.20 |                     1.02 |
|      12 |          473.6 s | 464.0 s |          5,310 s |   1.15 s |             9.96 |                     1.05 |
|      16 |          438.1 s | 428.0 s |          6,615 s |   1.43 s |            10.80 |                     1.04 |

Sixteen workers finish 8 % sooner than 12 for 25 % more test time, and use more cores than
a whole suite's share of 12. The share stays at 12. No file is the critical path any more:
the longest, `test/placement.test.ts` or `test/agents.test.ts`, took 40 to 45 % of a run at
12 workers.

**Cores per worker.** One whole suite at 12 workers in a cgroup of its own
(`handoffs/redesign/cpu-of.sh`) used 5,505 CPU-s in 497 s: 11.1 cores, or 0.92 a worker.
At `--parallel=8` on 9263ba29, before tickets 06 to 08, it was 5,582 CPU-s and 9.2 cores.
Sampled every 250 ms, which misses most processes shorter than that, the test processes took
2,438 CPU-s, 529 test hosts 1,346, 773 CLI starts 459, and 3,583 fake herdr and forge starts
39, where 11,448 fake herdr starts had taken 12 % before.

**Queueing.** Whole suites from separate worktrees on the same commit, started together,
with targeted runs of `test/yaml.test.ts` started 120 s in and every 360 s after:

| Case     | Suite |    Queued |  Built |     Ran | Ended after the start |
| -------- | ----- | --------: | -----: | ------: | --------------------: |
| 1 suite  | 1     |    0.06 s |  9.9 s | 464.2 s |               474.1 s |
| 2 suites | 1     |    0.07 s | 10.2 s | 462.8 s |               473.6 s |
|          | 2     |   473.2 s | 10.4 s | 458.9 s |               943.0 s |
| 4 suites | 1     |    0.06 s | 10.1 s | 464.4 s |               475.1 s |
|          | 2     |   474.6 s | 10.3 s | 469.7 s |               955.0 s |
|          | 3     |   954.6 s | 10.1 s | 445.6 s |             1,410.8 s |
|          | 4     | 1,410.3 s |  9.6 s | 473.8 s |             1,894.2 s |

Four suites all finished in 4.0 times one alone. The six targeted runs queued 0.06 to
0.19 s, each while no other small run held the reserve, and took about 15 s to build their
own executables. Sampled once a second, the budget's store held at most 14 workers of 16
(12 whole, 2 small), and at most 12 `--test-worker` processes ran.

**Responsiveness.** `git rev-parse HEAD` in the checkout, once a second: on an idle Machine
for 5 minutes, p50 4.99 ms and p95 7.72 ms; throughout the four-suite case, p50 6.87 ms and
p95 16.34 ms, 2.12 times the idle p95.

**Flakes.** Ten whole suites one after another took 457 to 498 s each including builds,
477.6 s at the median. Eight passed. Two failed one test each, and each passed when run
alone: two Flakes, both the self-improve scenario "a day's findings are filed or commented,
all-new Improvements start, and the summary says so", once under an unrelated id
(`test/baseline-unrelated-09.test.ts`) and once under its own (`test/baseline-09.test.ts`).
The workflow starts its Improvements concurrently, and the scenario expects them started in
order. The check logs of 14 to 26 October averaged about two Flakes a suite. No timeout was
raised and no retry added. The tenth suite first waited 432 s for the old suite lock, held
by a suite from a checkout without the budget.

Against the goals: a whole suite alone takes 474 s including builds, over the 6 minutes
aimed for, though it now runs at 1.03 times its summed test time over its workers (1.79 on
the base). Four queued suites finish within 4.4 times one; targeted runs are admitted at
once; the budget was never exceeded; and the suite fits its 12 cores. The probe's p95 under
four queued suites is over twice its idle p95. Ten suites had two Flakes, over the one
aimed for.

### Test-suite measurements, 29 October 2026

Run `run-af99447d` revalidated #246 (`4cc438f7`) and #253 (`68d583e1`) on master before
measuring `c56e9486455b33a6d3a74f131019e4a18020f980`, on vm-mk with Bun 1.4.4.
The targets remain 360 s including builds and a probe p95 at most twice its idle value.

The windows below were later invalidated as performance baselines. During the first
fix round, the shared Bun cache was found to contain filesystem and SQL counters left
by another Run. The filesystem counter normalized and counted every read, directory
listing and stat, and periodically sorted and wrote its results. Hard-linked installs
carried that instrumentation into both measured checkouts and their compiled binaries.
The owner confirmed the contamination and restored the shared files. The old numbers
remain here as historical observations, not evidence about pristine Collie performance.
This Run reinstalled dependencies in both its checkouts using a private cache and
`--backend=copyfile`. Its FS and SQL files match the published 4.0.1 tarballs, verified
against the lockfile's SHA-512 values, and have private inodes. Raw integrity records
and the invalidated profiles are kept in `handoffs/profile/dependency-integrity/`.

The driver and raw samples are in that Run's `handoffs/measure/`. `drive.ts` runs
`git rev-parse HEAD` once a second, recording wall time, child CPU time, involuntary
context switches, CPU/I/O/memory pressure, load, and the budget's held and waiting suites.
It also runs `sar -u -q -w -d 1`. A measured suite has its own systemd scope, whose
`cpu.stat` separates its CPU use from the rest of the Machine. Both the idle window and
the suite hold the host's Measurement lock, to take turns with run-2a1e10fe's measurements.
No competing load is started for the measurement; other Runs continue.

| Window (UTC)                  | Samples | Probe p50 | Probe p95 | Median load | Mean CPU pressure |
| ----------------------------- | ------: | --------: | --------: | ----------: | ----------------: |
| Idle, 10:44:46–10:49:46       |     300 |   5.07 ms |   7.79 ms |       15.74 |           10.35 % |
| Base suite, 10:49:47–10:59:38 |     591 |   5.90 ms |   9.95 ms |       32.55 |           36.00 % |

The base took 590.58 s including builds (10.45 s build, 580.13 s run): 5,069 passed,
11 skipped, and one timed out, across 324 files. The timeout was
`run-paths.test.ts`'s changed-claim test, which passed in a targeted verification afterward.
The suite used 6,252.81 CPU-s in its cgroup, averaging 10.60 cores; the Machine averaged
17.53 busy cores. I/O pressure averaged 0.55 %, and memory pressure was zero.
The probe's own CPU time stayed near 4.4 ms; its mean wall time rose from 5.46 to 6.36 ms,
with more involuntary context switches. This supports CPU scheduling delay as the
observed slowdown, with both suite and other Machine work contributing.

The probe p95 was 1.28 times idle, but only one suite waited behind the running suite.
This does not prove #216's four-suite target. The suite also misses #215's 360 s target.
Neither issue is resolved by these baseline numbers, and no budget or scheduling change
is justified by a window that does not reproduce the responsiveness failure.

Two per-test costs are removed without sharing mutable test state. The test preload
loads the Solid compiler only when a file imports JSX or Solid's server modules; other
files avoid loading Babel. The handlers still come from the installed Solid plugin.
A clean committed tree's fingerprint needs only `git status`, rather than three Git
starts. Dirty trees and failed status reads retain the diff and untracked-content reads.
Status explicitly includes untracked files even when the user's Git config hides them,
and the fingerprint of an ordinary unchanged tree retains its previous value.

The candidate, `621e7c3a1e753e3da511127b994138c44e00ec37`, ran at
11:09:20–11:23:33 UTC with the same budget, dependencies, and measurement driver.
It passed all 5,074 enabled tests, with the same 11 skips, across 325 files: four tests
were added. It took 850.52 s including builds (10.46 s build, 840.06 s run).
The probe's 851 samples gave p50 8.71 ms and p95 19.73 ms, 2.53 times the earlier idle p95.
No suite waited behind this one. The additional ten-minute passive observation also
caught no four-suite window; at most one suite waited in any recorded window.

Background CPU load was substantially different. The candidate's scope averaged
7.84 cores while the Machine averaged 21.93 busy cores, against 10.60 and 17.53 for the
base. Mean CPU pressure was 53.81 %, I/O pressure 0.10 %, and memory pressure zero.
The sampled cgroup ancestors had no CPU quota throttling. The final cgroup disappeared
before its closing `cpu.stat` read; its interval samples and `/usr/bin/time -v` remain
in `candidate-1/`. No other Run or workload was stopped to obtain these numbers.

These measurements show no elapsed-time gain and meet neither original target.
The differing background load also prevents attributing the elapsed-time difference to
the patch. The compiler-load and Git-start reductions have targeted regression proofs;
their whole-suite performance benefit remains unproved. #215 and #216 stay open, and
the full correctness gate remains CI's `test` job.

The first fix round adds a candidate scheduling mechanism for ticket 02. The old windows
showed scheduling delay, but the contaminated dependencies prevent treating them as an
attribution of pristine Collie's cost. The policy still needs fresh measurements.
A whole-suite child now
starts at nice level 10, or keeps an already lower priority, before the runner opens
its execution gate. Workers and the hosts and commands they start inherit that priority;
small runs retain their caller's priority. Admission, worker counts, and the reserve do
not change. `suite-priority-red` observed the whole-suite descendant still at nice 0;
`suite-priority-green` covers both kinds with real children, alongside the existing
hold and cleanup tests. The effect on probe latency remains to be measured.

The JSX regression was also run with JSX registration temporarily removed from the
lazy preload. `jsx-transform-disabled-red` failed because Bun's default JSX output
lacked Solid's `_$createElement`; restoring registration made both preload cases pass
in `jsx-transform-restored-green`. The temporary mutation is not part of the patch.

A fresh, uninstrumented profile of three placement scenarios still identified module
scanning and filesystem work as costs: `scanImports` accounted for 4.4% of self samples.
Registration was copying its generation again through the general entry loader.
It now imports the already unique generation through the same contract validation,
preserving separate module state and fresh imports when a host recovers work. The
directory is unique on every registration, including recovery in the same process;
`registration-recovery-red` and `registration-recovery-green` cover an edited external
helper across two Registries using the same state directory. The
`registration-copy-red` proof observed three directory copies for the first registration;
`registration-copy-green` observes two, then one for another generation: the shared
catalogue copy is reused and each registration keeps its own single copy. No persistent
source-content cache or weaker edit detection is introduced. Full-suite timings must
be repeated with pristine dependencies before claiming a gain or closing either issue.

Pristine qualification ran at 13:08–13:34 UTC, after run-bd4539a0's final completion
notice, using private FS and SQL dependencies checked against their published tarballs.
The original performance targets remain unmet or unproved:

| Window    | Revision                                   | Whole-suite time with builds | Tests                       | Probe p95 |
| --------- | ------------------------------------------ | ---------------------------: | --------------------------- | --------: |
| Idle      | —                                          |                            — | 300 probes                  |  9.219 ms |
| Control   | `c54a40b88eb57e1bd22faaaab6b6d5b8f10de387` |                     622.40 s | 5,076 pass, 11 skip         | 11.731 ms |
| Candidate | `0716a73754b1339e2de6138c1c9c879dad0771e0` |                     663.71 s | 5,078 pass, 11 skip, 1 fail | 12.974 ms |

Neither suite had another whole suite waiting. The candidate's probe p95 is 1.41 times
idle for the observed window, but that does not establish the required four-suite
condition or a benefit from the priority change. The control and candidate used
6,128.28 and 6,323.28 CPU-s respectively in their complete cgroups. Mean Machine use
was 18.60 and 19.08 cores, versus suite use of 9.86 and 9.53 cores. Mean CPU pressure
was 40.49% and 43.63%, with I/O pressure below 0.10% and negligible memory pressure.
There is no demonstrated whole-suite gain. The candidate's board-stream test failed
when a removed fake agent was still listed; it passed in the isolated diagnostic run.
That failure is retained, not counted as a green measurement. Raw evidence and the
qualification result are in `handoffs/measure/fix1-qualification.json` and the three
`fix1-*-pristine/` directories. The lock was released at 13:34:49.902 UTC.

Further module-load work removes the initial import that only learned an entry's id
before staging and importing it for registration. Registration now stages once and
uses that validated definition directly. `registration-single-import-red` and
`registration-single-import-count-red` exposed the extra copy and top-level import;
the green proof still checks separate registrations and external-helper recovery.
Revision calculation also reuses source bytes between import scanning and hashing
within one calculation. `revision-read-once-red` observed duplicate reads; its green
proof checks one read per source and an edited helper on the next calculation. This
cache ends with each calculation; dependency resolution and edit detection remain
fresh. These cuts need a new measured qualification, coordinated after the other
Run's next announced final-tree study; no further window was taken ahead of it.

On 30 October, the other Run's actual final-tree completion notice opened the next
qualification on `aedcd26dd6821134d1887e7c06780a8f0532dd71`. Both new attempts failed
to obtain an idle baseline while ordinary work continued on the shared Machine:

| Attempt | UTC window        | Probes | Probe p95 | Samples with a whole suite held | Samples with one waiting |
| ------- | ----------------- | -----: | --------: | ------------------------------: | -----------------------: |
| `fix1b` | 07:12:27–07:17:27 |    300 |  10.80 ms |                             199 |                      191 |
| `fix1c` | 07:32:13–07:37:13 |    300 |   9.14 ms |                              78 |                        0 |

These are contention observations, not qualifying idle measurements. `fix1b` was
interrupted after its control entered its initial phase; it completed no suite and
never started the candidate. The collector's new guard rejected `fix1c` before either
suite started. All 600 probes, the partial control log, and the rejection record are
retained in the Run's handoffs. No completed observation was repeated or discarded,
and no other Run was stopped or reprioritized. No measurement job remains running
from this fix step.

The collector now waits for live whole-suite requests to clear and rejects an idle
window if a whole suite runs or queues during it. Four-suite evidence additionally
requires the candidate's held budget entry to name a PID in its measured cgroup;
a candidate waiting behind another branch cannot prove its own scheduling policy.
Both guards have failing-first self-checks. The raw sampler retains this ownership
as an additive field; older observations are unchanged.

A separate whole-suite timing on the latest runtime, committed as
`d5710ea2e9d0de4704682a1e30ed6495479cfbfa`, started at 08:06:23 UTC. The host upgrade
to Collie 0.107.1 stopped its check at 08:14:41, before a suite summary or the driver's
final result. Its log ends with exit 130. Raw samples and the host interruption record
are retained under `handoffs/measure/fix1-final-head-suite/` and
`fix1-final-head-suite-interrupted.json`. It ran beyond 360 seconds, but it is an
interrupted observation, not a completed timing or correctness result. No replacement
measurement was started.

At the end of fix round 1, the source had targeted cost and preservation proofs, but
no qualifying whole-suite measurement. Its last completed pristine candidate took
663.71 seconds on `0716a737`. No required four-suite responsiveness window has been
observed. Both remain blocking findings, with no claimed performance gain or issue
closure. Further per-test cost reduction and a qualifying natural queue observation
are still required. The supplied plan forbids starting load solely to create
contention; a controlled-load exception or different infrastructure requires the
human's decision. The CI correctness gate remains the `test` job.

Fix round 2 shares one source-tree read between a Registry registration's revision
and staging. The failing-first `fix2-registration-source-red` observed four root
directory listings for one registration; its green check observes one listing and
one read of each source, while retaining separate imports and copies per generation
and fresh external-helper recovery. The source snapshot lasts for that registration
only. The six focused loader suites pass, including entry, helper and prompt edits
while older work keeps its generation. These operation counts establish the removed
duplication; they do not establish either whole-suite performance target.

Three fixed AB/BA pairs profiled the same three placement cases on `e51af012`
and `cdd63d94`, using the isolated checkout, Measurement lock and private dependencies
checked before and after every process. All six processes passed. Median wall time
was 7.215 versus 6.963 seconds; median CPU time was 11.25 versus 10.77 seconds. One
candidate process took 10.640 seconds, so these observations do not establish a gain
beyond noise. Every observation and profile is retained under
`handoffs/measure/fix2-placement-pairs/`.

The filesystem-boundary check also found attempts to read ordinary source files
as directories. The source walker now checks file type before a
directory read. `fix2-file-directory-red` observed one such attempt; its green check
observes zero. Directory links remain named without traversal, and the revision
proof retains that behavior while checking fresh reads after an external-helper edit.

Qualification `fix2a` completed on `b193bbe9840fb29e4da277a9cc7cecb2e0ff4827` without
a host interruption. Its 300 idle probes had no whole suite held or waiting and a
p95 of 8.957 ms. The whole suite took 592.60 seconds including builds, used 5,676.67
CPU-s in its cgroup, and reported 5,213 pass, 11 skip and one failure. Its 592 owned
samples had no second whole suite held and no waiter; overall probe p95 was 9.86 ms.
There were zero qualifying four-suite samples. Both targets remain unmet or unproved;
these different revisions and workloads do not establish a causal suite gain. Raw
logs, samples, integrity checks and the result remain under `handoffs/measure/fix2a-*`.

The board-stream failure was reproduced with diagnostics: generic-title naming
overwrote the test's external `Renamed` task label with `Hi`, so its first subscriber
correctly received the wrong title. Naming had checked the task before a herdr call
and later written that stale record. Two deterministic tests change the task during
workspace listing and renaming; both failed before the fix. Naming now checks the
current task after those calls and preserves newer edits and metadata. The original
board-stream assertions and timeouts are unchanged; no delay, skip or retry repairs
the failed measurement, which remains recorded as a failure.

A fresh trace of three placement cases recorded 18,140 file opens, including at
least 5,912 `ENOENT` results. Absent Run metadata files were repeatedly opened. An
experiment used fresh directory listings to skip eight missing-file reads per view;
its preservation checks and 166 affected tests passed. In three fixed AB/BA pairs,
however, median wall time worsened from 6.956 to 7.174 seconds and CPU time was
effectively unchanged, 11.00 versus 10.96 seconds. The experiment was reverted.
Every observation is retained under `handoffs/measure/fix2-view-pairs/`; fewer
file reads alone did not justify the added complexity.

The placement tests now poll the existing status API while waiting for completion,
then read the full Run once for their assertions. Three fixed AB/BA pairs on
`943649c5` and `973a35c2` passed all three selected cases in each process. Median
CPU time fell from 11.11 to 10.45 seconds; the candidate range, 10.27–10.54 seconds,
was below the control range, 10.81–11.33 seconds. Median wall time fell from 7.416
to 7.309 seconds. The complete placement and finished-poll files retained all 75
tests and 305 assertions. Wait schedules, limits and final assertions are unchanged.
Raw observations remain under `handoffs/measure/fix2-status-pairs/`; this focused
CPU reduction does not establish either whole-suite acceptance target.

Qualification `fix2b` ran on `196d68609294168d215fd2c1cc8c48b325f39237`.
Its 300 idle probes had no whole suite held or waiting and a p95 of 9.012 ms.
The whole suite took 719.34 seconds including builds: 5,215 passed, 11 skipped
and one failed, across all 5,227 tests. Its cgroup used 6,309.39 CPU-s. The 718
owned samples had no whole-suite waiter and no qualifying four-suite sample.
Mean Machine and suite use were 20.66 and 8.78 cores. CPU stalls averaged 51.60%;
I/O and memory stalls averaged 0.214% and 0.079%. The scope's ancestors had no
CPU quota, restricted CPU set or recorded throttling. These shared-Machine
observations establish no causal suite speedup.

The failure was Helle's resume test: it granted the fake claim after 30 ms before
the client had necessarily read the pending state. The fixture now waits for the
client's first status output before that same 30 ms wait and grant. Every assertion
is retained. The case passed 20 repetitions; its full file passed all 54 tests and
138 assertions. This repair does not turn the failed whole-suite observation green.

The installed CLI changed from 0.108.0 to 0.108.2 five seconds before `fix2b` ended;
the measured suite used its own executables built from the frozen candidate.
The host stopped afterward, at 10:18:54 UTC, and restarted at 10:19:00 UTC.
That stop interrupted the separate passive observer after 1,324 of its planned
1,800 samples. None showed a whole-suite waiter. Every sample and the exit-130
record remain in `handoffs/measure/fix2-natural-queue-interrupted.json` and its raw
directory. The completed whole-suite result, context and integrity checks remain
in `handoffs/measure/fix2b-*`; no completed observation was retried or discarded.
Both original acceptance targets remain unmet or unproved. The CI correctness
gate remains the `test` job; no local `check` gate was run.

Fix round 3 revalidated prerequisites #246 and #253 against freshly fetched
`d410ba3ec60f6f39c35f237317d85da17705dab9`. Qualification used merged revision
`efeb6a54ff6e4df7d1188993c4130abfdd98be26`, the existing isolated checkout,
and the Machine Measurement lock. Private copyfile installations of the new
Effect 4.1 filesystem and SQLite dependencies matched integrity-verified published
tarballs before and after each process. Earlier dependency manifests remain unchanged.

The 300 idle probes had no whole suite held or waiting; their p95 was 8.433 ms.
The complete suite took 888.56 seconds including builds, with 5,280 passes,
11 skips, and one failure across 5,292 tests. The failed stage claim give-back
scenario expected suspension but observed completion. A focused diagnostic also
failed one of its two variants; its cause remains unresolved. Neither observation
is counted as a green suite result or repaired by a retry.

The suite's 887 owned samples contained no whole-suite waiter. Overall probe p95
was 16.005 ms, which cannot prove the required four-suite condition. Mean Machine
and suite use were 21.49 and 8.79 cores; median load was 50.35. CPU, I/O, and memory
stalls averaged 56.92%, 0.423%, and 0.064%. These observations do not isolate an
exclusive external cause or prove a benefit from the worker priority change.
The final cgroup CPU total was unavailable after the scope disappeared;
`/usr/bin/time` retained 4,744.26 user CPU-s and 1,767.01 system CPU-s.
Raw data, context, protocol, and dependency checks remain under `handoffs/measure/fix3-*`.

A separate shutdown experiment removed process-table scans when a host had no
checks to signal. Its failing-first regression observed three scans, then zero;
all 32 shutdown safety tests passed. Three fixed AB/BA pairs compared `efeb6a54`
with `20a6a0e9`, using separate compiled binaries and the same three engine cases.
All six processes passed. Median CPU time fell from 12.24 to 11.97 seconds,
but the ranges overlapped: 12.02–13.51 versus 11.82–12.18 seconds. Median wall
time fell from 7.884 to 7.544 seconds. The recorded retention rule required
a CPU gain beyond observed variation, so the experiment and its regression were
reverted in `207c823d`. Every observation remains under
`handoffs/measure/fix3-shutdown-pairs/`; no replacement pair or candidate suite was run.
Both original performance blockers remain accepted and unresolved.

Fix round 4 revalidated #246 and #253 on fetched master `e8d02a5d` and used the
merged runtime `90ca541f`. A direct-entry loading experiment reused the source
traversal already needed for its revision. Its failing-first regression observed
two reads instead of one; the changed loader read once and imported an edited
outside helper freshly. The complete discovery file passed all 14 tests.

Three fixed AB/BA pairs compared `90ca541f` with `0af9f7a9` on the full
`baseline-unrelated-03` scenario file. Each of the six processes passed 35 tests
and 379 assertions. Control CPU times were 86.36, 89.88, and 86.72 seconds;
candidate times were 91.25, 89.34, and 86.76 seconds. Median wall time was
73.160 versus 78.037 seconds. The recorded retention rule failed, so the
experiment and its added regression were reverted in `f720b8a4`. No replacement
pair was run. `dc7acd15` replaces four native array calls in an existing revision
regression to satisfy Effect 4.1 lint. Its runtime matches `90ca541f`.

The final qualification attempt used frozen revision
`dc7acd1553660a3e395a28fa7d0ab977b7a5b5f7`.
All 300 idle probes remain recorded, but the entire baseline is unqualified:
another Run reported targeted checks from 12:42:34 to 12:43:00 UTC within that
window. Its descriptive p95 of 10.578 ms is not used for acceptance. No sample
was selected out, and no replacement idle window was collected.

The whole-suite attempt began at 12:47:17 UTC. Its last retained sample was at
12:59:46 UTC, and the host log records version 0.109.1 starting at 12:59:52 UTC.
The command ended with exit 130 and four files still running. Its 749 samples
span 749.119 seconds; this exceeds the target but is not a completed suite time.
There is no final test summary. Before interruption, two stage claim give-back
cases expected suspension but observed completion; their cause remains unresolved.
The attempt was not retried or labeled green.

The 748 owned samples contained no whole-suite waiter or qualifying four-suite
sample. Their descriptive probe p95 was 14.172 ms. Mean Machine and suite use
were 20.80 and 9.72 cores; CPU, I/O, and memory stalls averaged 50.588%, 0.327%,
and 0.002%. These observations establish no exclusive external cause or timing
acceptance. A later report of prototype work from 13:15 onward does not overlap
the retained samples and does not invalidate them.

The passive phase could not start before the host interruption. Collected
separately from 13:41:58 to 14:11:58 UTC, it retained 1,799 observations with no
whole suite running or waiting. The gap is explicit; this was neither a whole-suite
retry nor a replacement idle window. No four-suite condition was manufactured.

All protocols, raw observations, dependency-integrity guards, the idle
invalidation, and the interruption assessment remain under
`handoffs/measure/fix4*` in Run `run-af99447d`. No completed observation was
retried or discarded. Both original performance requirements remain unmet or
unproved; the full correctness gate remains CI job `test`.

### Test-suite measurements, 2 November 2026

Run `run-40796ebf` followed up `run-af99447d` on vm-mk (24 cores, Bun 1.4) at
`956e73dbee4658d356418664c7ba2e6982937034`, against the same targets: a whole
`bun run test` alone in at most 360 s, green (#215), and the probe's p95 with four whole
suites queued at most twice its idle p95 (#216). The driver (`drive.ts`, the 29 October
method) and raw samples are in that Run's `handoffs/measure/`. Each window held the
Measurement lock; other Runs' work outside the lock continued. Suites ran from four
separate checkouts of the same commit.

Attribution on e95d5fd8 showed the suite's CPU going to child processes and SQLite
rather than test code: 6,473 CPU-s and 13,520 process starts in one suite, and 44,616 SQL
statements in `test/baseline-01.test.ts` alone, 13,500 of them per-shard lock deletes.
The branch therefore runs the engine on one shard
([ADR-draft-one-runner-holds-one-shard](adr/draft-one-runner-holds-one-shard.md)).

| Window (UTC)                          | Samples | Probe p50 | Probe p95 | Result                        |
| ------------------------------------- | ------: | --------: | --------: | ----------------------------- |
| q1 idle, 09:48:09–09:53:08            |     300 |   5.32 ms |   9.03 ms |                               |
| q1 alone, 09:53–10:03:43              |     633 |   5.39 ms |   8.89 ms | 633.56 s, 5,342 pass, 0 fail  |
| q1 four, ≥ 4 suites 10:03:44–10:15:53 |     729 |   6.28 ms |  12.31 ms | interrupted 10:17:31          |
| q2 idle, 10:19:43–10:24:43            |     300 |   5.11 ms |   9.33 ms |                               |
| q2 four, ≥ 4 suites 10:24:45–10:35:59 |     674 |   5.59 ms |  10.27 ms | completed 11:09:10, see below |

The alone suite used 6,594.9 CPU-s, 13,561 process starts, and per-file time summing to
6,894 s at 12 workers; `test/agents.test.ts` was the longest file at 200 s. At 12 workers
that sum alone is about 575 s, so #215 needs roughly a third less work in the suite, not
better scheduling. **#215 remains unmet.**

The q1 four-suite window ended when the host restarted for Collie 0.110.1, with suite 1
green and suites 2–4 cut off; over its 729 samples the ratio was 1.36. The q2 rerun
completed: its 674 samples with four whole suites held or waiting give a p95 of 10.27 ms,
1.10 times its idle 9.33 ms (mean 18.4 busy cores, 38 % CPU stall), so **#216 is met at
956e73db**. Its suites took 675, 1,372, 2,039 and 2,666 s, queued one behind another.
Three passed 5,342; one failed 1 of 5,342: `test/verify.test.ts`'s "a tree git cannot
stage is no tree" test, which is master's (#284) and passed in the other four suites.

The branch later took master's herdr-core migration (#289), which rewrote the fakes most
of the suite runs on. Neither window above measured that tree.

### Test-suite measurements, 4 November 2026

Run `run-8afaffc4.implement` took #215 to the host's Measurement on vm-mk (24 cores, Bun
1.4.4). Its plan is ticket 05's benchmark plan: `tools/suite-bench.ts` (harness commit
`7b4af6da`) runs one whole `bun run test`, 3 samples a side, `suite.own_ms` primary and
`suite.cpu_ms` and `suite.passed` as guardrails. The base is master `4be825d2` plus the
harness. Its attribution, on `b314b578`, is `handoffs/215-attribution.md` in that Run.

Neither Measurement got past the base's first sample, because master's own suite went red
there. A failed sample is not recorded, so neither has a median or a verdict. The load
figures are the suite's own report, at admission and at its end. The second was started
only once the lock was free and the 1-minute load was below 8, the lowest vm-mk's
background (dockerd, kubelet, Falcon, the Collie host) allowed in two hours of waiting.

| Measurement                                        | Pass        | Candidate  | Load       | Base suite                                 |
| -------------------------------------------------- | ----------- | ---------- | ---------- | ------------------------------------------ |
| `run-8afaffc4.implement-measurement-1793784587902` | calibration | `b314b578` | 10.3, 24.2 | `Failed`: ran 753.25 s, 5,496 pass, 1 fail |
| `run-8afaffc4.implement-measurement-1793793402735` | calibration | `14a02889` | 7.5, 29.5  | `Failed`: ran 832.21 s, 5,493 pass, 4 fail |

The tests that failed on the base:

- In both: "a plan chained into implement writes a speed-up ticket's criterion as a
  Measurement…", at 31.9 s and then 32.5 s, and in the second, 31.8 s under an unrelated
  id. Its timeout is 120 s, so what ran out is most likely its `until()` wait for the
  implement Run's first build prompt (1,000 tries 20 ms apart). The Measurement keeps
  only the last 4 KiB of output, so the error itself was lost.
- In the second only: "a tune-up whose last rally fix lands after the last review proves
  its outcome on the fresh review delivery took", under an unrelated id, at 45.4 s; and
  `test/verify.test.ts`'s "a tree git cannot stage is no tree", at 0.25 s. That test
  also failed once on 2 November.

Per-file time summed to 8,501 s and 9,318 s in these two suites, against 6,894 s on
2 November, on a busier vm-mk.

Cuts: one was made, and it is not yet measured. A fingerprint now takes three git starts
once its checkout is known, not five (`14a02889`); it is kept. No `final` Measurement was
taken: with the base red under a quiet start, the Run stopped measuring, and the human then
gave the measurement and the 360 s proof to another Run already doing that work. **#215
remains open until that Run's `final` Measurement.**

### Test-suite measurements, 12 October 2026

Measured with `/usr/bin/time bun run test`, Bun 1.4.3, Linux and 20 available logical CPUs.
Wall time includes both executable builds. The package cache is warm unless stated; no
suite results are reused. Queuing behind another suite adds waiting time.

| Change                                                                   | Wall time | Result                                        |
| ------------------------------------------------------------------------ | --------: | --------------------------------------------- |
| Initial tree                                                             |  110.65 s | 2,369 passed; four fixture-isolation failures |
| Compiled binary retained by isolated worlds; harness cleanup fixed       |  100.43 s | 2,374 passed                                  |
| Controlled client timeout clocks and package metadata reuse              |   65.35 s | 2,375 passed                                  |
| All available CPUs, smaller fake CLI runtime and native fixture commands |   56.17 s | 2,379 passed                                  |
| Command lifecycle regressions and complete group cleanup                 |   56.63 s | 2,381 passed                                  |
| Same suite with no scheduling estimates                                  |   70.85 s | 2,381 passed; slow files started later        |
| Seeded scheduling estimates, no saved timings                            |   54.15 s | 2,381 passed                                  |
| Seeded estimates, empty fixture package cache and no saved timings       |   56.08 s | 2,381 passed                                  |
| World command cleanup, empty fixture package cache and no saved timings  |   58.10 s | 2,382 passed                                  |
| Final world cleanup and exact binding matching, warm cache               |   55.53 s | 2,382 passed                                  |

Every original test title is still present. Nine regressions were added for binary and
lifetime settings, toolchain validity, installer environment and temporary files, host
exit and surviving commands before fixture removal, command output and environment, and process-group cleanup.
The workflows still use the real engine and SQLite; host proofs still drive the shipped
executable. Installed harness checks and real compiler checks still run.

Experiments discarded after measurement:

| Experiment                                      | Measurement                                     | Decision                                                                            |
| ----------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------- |
| Shared package cache without offline preference | 7.51 s fresh versus 7.45 s shared for authoring | Metadata refresh still dominated; use offline preference with normal fetch fallback |
| Split the four longest files into eight         | 67.26 s and 73.55 s                             | More simultaneous engine work increased CPU cost                                    |
| CPU affinity for long files                     | 59.26 s best, excluding builds                  | Little margin and machine-specific allocation                                       |
| Lower priority for the other files              | 56.86 s, excluding builds                       | No useful gain over the simpler final runner                                        |
| Fixture stop grace reduced from 500 ms to 1 ms  | 70.33 s after fixing an exposed exit race       | No overall speed gain; keep 500 ms and wait for process exit                        |

The fake CLI's minimal runtime reduced 50 isolated starts from 1.724 s to 1.318 s. Native
fixture command execution reduced 100 `/bin/true` calls from 131 ms to 110 ms; full-suite
measurements, rather than those microbenchmarks, decide whether the changes stay.

### Follow-up measurements, 13 October 2026

The same runner remains at 20 workers. A fresh green baseline took 55.25 s with 2,382
tests passing. Two fixture races were repaired: a world's cleanup awaits the child's
exit promise, and the Home proof waits for each real sleep registration before moving
its test clock. The Home proof still covers seven restatements over 24 hours and now
also checks each four-hour sleep. Delaying the filesystem operation by 100 ms reproduced
the old failure and passed with that synchronization.

The final complete verification passed all 2,382 tests in 60.98 s including builds
(57.98 s reported by the test runner). This follow-up improves reliability; the timing
variation does not establish a further speed gain.

| Experiment                         | Measurement                              | Decision                                                     |
| ---------------------------------- | ---------------------------------------- | ------------------------------------------------------------ |
| 12 workers                         | 58.83 s; all passed                      | Keep 20 workers                                              |
| 28 workers                         | 63.06 s; all passed                      | More workers did not help                                    |
| Elapsed-time clock pacing          | 53.96 s; two failures                    | Reject IO-sensitive stop/resume regressions                  |
| Append Git fixture config directly | 71.13 s; a Home timeout                  | No gain established; restore real Git configuration commands |
| Larger SQLite statement cache      | Focused suite 21.28 s versus 21.11 s     | Too little gain to justify a production change               |
| Precompiled Solid compiler preload | 68.28 s; all passed                      | Faster isolated starts did not improve the suite             |
| Lazy Solid compiler preload        | 56.63 s; all passed                      | No useful gain over the existing preload                     |
| Minified compiled CLI              | Help-start median 50.0 ms versus 54.4 ms | Smaller binary started more slowly                           |

### Measurements with the peer and forge coverage, 13 October 2026

After merging the latest master, the suite has 2,642 tests. On the local Linux machine
with Bun 1.4.3 and 20 available logical CPUs, the first complete green baseline took
113.05 s including builds. These measurements cover more tests than the earlier table.

The peer-settings proof now waits for both the model's timestamp and the Flock sender,
then asserts that snapshot. The timestamp and sender are written separately; observing
the first write is not evidence the whole update finished. A temporary 100 ms delay
between those writes reproduced the old failure and passed with that synchronization.
The delay was removed from production code.
The synchronized suite passed all 2,642 tests in 101.05 s including builds; lint,
formatting and type checking also passed. The variation from the first baseline is
larger than the I/O-thread experiment's apparent gain, so no gain is established there.

| Experiment                     | Measurement                         | Decision                                                    |
| ------------------------------ | ----------------------------------- | ----------------------------------------------------------- |
| 10 workers                     | 124.25 s; all 2,642 passed          | Keep 20 workers                                             |
| Two Bun I/O threads per worker | 106.06 s; one peer-settings failure | No default change; exposed the incomplete settings snapshot |

The forge fake's original source wrapper took 3.174 s for 30 sequential, validated
`--version` calls (103.76 ms median). Its minimal source runtime took 2.751 s
(87.27 ms median); the compiled fake took 0.380 s (12.68 ms median). Each call's output
and exit were checked. The same fake still answers both forges, records notes and exposes
nonzero exits; new regressions cover executable selection, literal arguments and the
source fallback with no Bun command on PATH.

With that compiled fake, two full runs passed all 2,644 tests in 96.46 s and 94.78 s
as reported by Bun. The latter took 97.28 s including builds. The first queued behind
another suite, so its external wall time is not a useful execution comparison. The
runner now prints its time including builds after it takes the suite lock, excluding
queuing. Startup improved, but the overall gain is within the full suite's observed
variation. Reporting and resume are now the longest files, each about 94–95 s.

A further split moved the three reporting harness cases and the first resume collection
case into two more files, with shared fixtures and every assertion and timer retained.
All 2,644 tests passed, but the suite took 105.34 s including builds (102.57 s in Bun).
The workflow files and remaining reporting file slowed under that distribution of work.
The split was reverted.

The old checked-in scheduling seed covered 183 files and omitted both reporting and
resume. Starting with that seed and no saved timings passed all 2,644 tests in 143.36 s
including builds (140.82 s in Bun). Refreshing the seed from measured durations for all
196 current files, again with no saved timings, passed in 97.79 s including builds
(95.32 s in Bun). This improves a fresh checkout by 32%; durations only are saved, and
every test still runs. Later runs continue replacing those estimates with local timings.

The remaining executor fixture now uses `fakeHerdrCommand` too. Its ten unchanged tests
passed in 0.680 s versus 2.04 s with the source-only shim (3.23 s versus 4.49 s including
builds). Final verification from the committed scheduling seed passed all 2,644 root
tests in 100.11 s including builds (97.41 s in Bun), with every original test title still
present. Formatting, lint, type checking and the compiled CLI smoke check passed.
Desktop's separate suite passed all 122 tests in 0.723 s after its frozen dependencies
were installed; its initial errors were missing local packages.

Release CI exposed a cache-isolation bug masked locally by `/tmp` being on a different
filesystem from `.scratch/test-packages`. The `backend = "copyfile"` Bun configuration
did not prevent hardlinks on CI. Changing the stale-Effect fixture's installed manifest
therefore changed the cached manifest too, breaking the later real authoring proofs.
Running that file with `TMPDIR` under `.scratch/` reproduced both failures. The fixture
now detaches the manifest before editing it and asserts a hardlinked copy stays unchanged;
the unsupported backend configuration was removed. All 15 authoring tests passed with a
fresh cache and the fixture directories on the cache's filesystem after that correction.

## Retained Run material

The catalogue and exact-revision receipts live in `host.db`, migrated by `src/store.ts`.
`src/artefacts.ts` discovers only approved Run collections and keeps immutable SHA-256
blobs under each Run's `.artefacts/`. It checks source stability before committing a
revision. Original readers keep their references; catalogue operations do not alter proof.

Receipt requests and results commit in the same transaction as the receipt. Retried
requests return their saved result without overwriting later choices. The existing
Actor audit records the front door and requesting agent. Catalogue writes notify
StoreWrites for that Run; unchanged observations produce no notification or audit.
Content revisions are durable integers, independent of the Run model's epoch and sequence.

The native record reads bounded revision parts, verifies their digest, and fences worker
and RPC completions by opening serial and selection generation. Video owns one bounded
frame queue. Linux decoding, seeking, and audio synchronization run through GStreamer
away from the UI thread. macOS uses the pinned Rune player. Linux's existing bundle step
copies the required plugins, dependency closure, scanner, and copyright notices into the
bundle. Its private plugin path is installed before threads start.

Registered files are rows of the same catalogue, keyed by their normalized path. A
registration request's result is kept beside it, so a retry replays it. Tracking runs
in the host's side jobs through `src/artefact-refresh.ts`, which coalesces one refresh
per source, holds two permits, times a check out after five seconds, and backs a failing
source off. Desktop's `artefactImport` registers a local path directly where the Run is
on this computer, and otherwise sends it through the host's upload store first.

A link, Claude artefact, or Site is a row keyed by its provider resource and namespace,
or else by its URL; it has no revision bytes unless an export was registered beside it.
`refreshCopy` follows that export and leaves the provider observation alone, and
`observe` asks a `ProviderReaders` entry for the provider, if one is provided, under a
four-second timeout, leaving time to record its failure before the batch deadline.
None ships, so production registrations stay `untracked`.

See [the material guide](artefacts.md#evidence-by-layer) for the checks at each layer and
the native operator observations that remain pending.

`artefactSearch` reads cached catalogue metadata newest detected first, a page at a time.
Triggers on `collie_artefacts` keep `collie_artefact_words`, an SQLite FTS5 table, in step
with every write. Each artefact's row there holds its title, description, URL, source and
export source in a column each, so a phrase never spans two fields, and facet tokens for its
Run, kind, role and whether it is unseen, and its rowid is a slot in `collie_artefact_slots`: the
detection time in milliseconds times 2^20, plus a counter for artefacts detected in the same
millisecond, which come newest written first. Every search that asks for that order with
`written`, as `searchFlock` does, is one FTS5 match walked down that rowid and stopped at the
page's end, so it visits only the catalogue
rows it answers with and never the board or the Run list. A History Run's material is found
like a Live one's. A query is one phrase whose last word may be a prefix. The cursor's
artefact is found by its slot; if it was detected again or removed since, the next page
starts again at the top of its old millisecond, so it may repeat that millisecond's matches
but skips none. A caller from before the index sends no `written`, and gets its old order and
cursor: ties in a millisecond by Run and id. Its walk starts below the end of the cursor's
millisecond and stops at the page's last millisecond,
and only that millisecond's ties are sorted before any catalogue row is read. A host's coverage is zero unless the search names a Run, when it is one if the
host holds that Run, found by its key in `collie_runs` without reading its record; clients from
before this index route reads and changes by that coverage. Each Machine searches its own index,
and a bare id held on two Machines is refused as ambiguous, whether or not both match. A read or a change finds the Run's owner apart from search, with `runOwner`,
which asks each Machine whether it holds that Run: the CLI asks its host for the Run's view,
and Desktop for the Run's progress.
Discovery fills the catalogue in the side jobs' pass over Live Runs and on a catalogue read
or refresh. Discovery processes at most eight source entries per Run per attempt. It saves
its SQLite cursor after a catalogue change or when it reaches the discovery budget.
An interrupted attempt can safely revisit entries since the last saved cursor.
An unchanged file, or a source whose failure is unchanged, writes nothing: its observation time records when discovery last changed it.
Receipts, ids, and provenance remain in the existing catalogue.
Cold catalogue reads return cached metadata immediately and schedule discovery through the existing bounded refresh jobs.
Explicit refresh has a five-second deadline, including the wait for that Run's permit, and returns retained metadata if it expires.
The Task Runs read uses the host's registry and each Run's recorded artefacts, including prepared
narratives. Each board update gives the background pass its Live Runs. Reading an archived Task
queues background discovery for the Runs on the requested page in batches of eight. A Run
that reaches its file budget rejoins the queue at its saved cursor, reusing its sorted
collection listings for the rest of that drain. Overview
follows catalogue writes for the Runs it shows and includes newly recorded evidence as it arrives.
While Overview follows them, the host watches each archived Run's four collection roots, or a
missing root's nearest parent until it appears, never the Run's own `.artefacts` store. Each
root's parent is watched first and the root only once that watch is ready, so a root renamed,
removed or replaced at any point is walked again and, once it exists, watched again. A watch
becoming ready, or a change under it (debounced), marks the Run stale and drives its discovery
through the same refresh jobs; the drain in flight finishes its walk, and the next slice starts a
fresh one from new listings. A slice that times out is retried until a walk finishes with the
Run no longer stale. So a file written before the watch was ready, between slices or after the
drain is found. The watch ends with Overview's subscription.
Each reconciliation attempt prepares at most eight narratives, checks eight registered sources, and discovers eight collection entries.
Registered-source checks rotate between attempts; discovery keeps its durable cursor for both explicit and background work.

`src/artefact-search.ts` merges host pages by installation identity, preserving each
host's cursor and coverage. Machine requests use four concurrent slots and fifteen-second
deadlines; failed routes remain named in partial responses. Desktop, CLI, and chat share
this search. Read and mutation routes resolve the owner before asking that host, including
Runs outside current cards. The native page fences search and seen responses by request
generation and opens results through the existing record serial and preview fences.

`src/narrative-reports.ts` derives reports from the full known card and recovery journals.
It groups recovery events by episode and keeps their original order in Markdown under
the Run's `.reports/`. Registration retains those bytes in the existing catalogue.
The additional SQLite rows cache preparation state, source fingerprints, and report
references; they contain no report bodies or second catalogue. Original journals and
Outputs are never rewritten. Unknown source dates and Steps remain unknown.

Automatic preparation handles at most eight changed sources per Run attempt, through
the existing coalesced side jobs. It gives the latest source a place and rotates older
work using a durable cursor. A failed source cannot hold the front after restart.
Board reads query only the cached projection. An unchanged source produces no report
write or invalidation. Deterministic source paths and registration requests recover
interruption after file persistence or catalogue registration without duplicating ids.

The accepted agent Output path records the complete supported narrative in its existing
card journal. The healer and investigator accept additive report/summary fields; older
Outputs still work. A Heal may register only a Markdown report from its own handoffs,
including a real-path check. Its recovery control remains deliver/resume for the Run it
heals, and the host still judges recovery from facts.

Remote helpers send their registered references in the existing authenticated Run-link
notice. The receiver checks that addresses belong to that sender's Run and installation,
then projects the links on the parent Task. Reads and seen receipts go to the owner
through the existing artefact routes. Native **Open report** uses the formatted Markdown
reader and its record/selection fences, with a legacy detail route until registration succeeds.
