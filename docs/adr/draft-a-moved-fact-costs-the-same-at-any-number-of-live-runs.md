# A moved fact costs the same at any number of live Runs

**Status: proposed** by the follow-up to cego/collie#583 (run-94f31e7e).

**Extends:** [ADR-draft-the-host-works-only-when-asked-or-told](draft-the-host-works-only-when-asked-or-told.md)
D10 (only the cards a moved fact names are derived) to every pass a moved fact starts, and its D15
(the History-size gate) with a gate on live Runs.

## What was true before

#583's Changes made the host's cost flat in History. Its cost still grows with the number of live
Runs. On vm-mk, on the 1.19.0 host:

- On 2026-12-05, with 3 live Runs and load 2.5, the main thread used 12.8 % and the process 23.1 %
  over 600 s.
- On 2026-12-07, with 20 live Runs and load 47 to 73 on 24 cores, the main thread used 73.4 % and
  the process 98.8 % over 300 s. Board builds took 5 to 28 s. A `verify` stream took 4 to 5 s to send
  its first value (42 streams in 10 minutes), the `faces` stream 15 to 17 s, and a Git sync round
  5 to 12 s for 5 to 18 branches.
- Over the host's life the most frequent spans were `Compactors.takeHarnessQuestions` (38k),
  `DeliveryQueue.read` (26k), `Compactors.externalSubmits` (22k), `Engine.viewOf` (19k) and
  `Artefacts.reconcile` (16k). Question tending ran on every board change, and each pass read every
  live Run's delivery queue and every live agent's harness questions and submits.
- The trace that showed this stopped arriving: the local OTLP collector stopped ingesting after a
  few minutes of a host under this load, and a restart can bring up a host without
  `OTEL_EXPORTER_OTLP_ENDPOINT` (#706).

## Decision

**D1. A pass a moved fact starts visits only what the fact names.** A delivery queued for a Run, an
agent's state change or turn, a harness hook's notice of a question or a submit, or a decision
closed names its Run or agent, and question tending, missed-message superseding and delivery
submission visit that Run or agent alone. Git sync reads a branch in full only when the branch's
own head or index moved since its last read, or on the 5-minute backstop; a card's revision moving
reads no branch. A board change starts no pass over every live Run or agent.

**D2. The one walk over every live Run is the host's start**, as the start pass that tends set-aside
questions does today (#679). A notice the host missed while it was down is found there.

**D3. A stream's first value waits for no build and no walk.** `faces` and `board` send the last
publication's encoding first. `verify` sends its first value from the running Checks the host
holds and a usual duration it keeps per Check, never from a read of every Run.

**D4. The host is profiled on request.** `collie host profile` samples the running host's CPU for a
window it names, through the runtime's own profiler, writes the profile under the state directory
and answers a ranking of functions by self time. It needs no environment variable, no restart and
no collector, and a host that is not being profiled does nothing for it. OTLP tracing stays for
latency and span trees.

**D5. A live-Runs gate.** A bench runs the host with 5 and with 20 live Tasks under one pinned
workload and reports, per moved fact, the files the host read, the commands it spawned, the rows it
read and the cards it derived, beside host CPU per live Run, board build p99 and the first-value
times of `faces` and `verify`. It fails when any per-fact count at 20 exceeds 5's by more than 10 %
plus a small floor. Its `--plant` mode walks every live agent on each change, and the gate must
fail it. CI runs it beside the History-size gate.

## Consequences

- A host with 20 live Runs does per change what a host with 5 does. What grows with live Runs is
  the work those Runs ask for, not the host's bookkeeping of them.
- A harness hook that wrote a file the host used to find by reading it now also tells the host,
  through the `wrote` notice it already serves. A hook that cannot reach the host is caught at the
  next start (D2), not on the next board change.
- #706 stays open: a ranking no longer depends on the restarted host's environment.
