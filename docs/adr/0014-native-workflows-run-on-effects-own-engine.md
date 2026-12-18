# Native workflows run on Effect's own engine

**Status: accepted, and proven rather than argued.** The proof is
`test/native-runtime.test.ts`, the mechanism is `src/native.ts`, and
`collie native --dir <dir>` is the host it drives. Nothing described here is in the path of
a Markdown workflow yet; converting those is later work.

[ADR-0028](0028-names-are-the-domains-and-the-proof-drives-the-shipped-host.md) renames
what this page calls `collie native`, `src/native.ts`, `test/native-runtime.test.ts` and
`native.db`, and the proof now drives `collie host`.

**Amended 2026-10-07: Effect 4.0.1.** The proof is now `test/engine.test.ts`
(`test/native-runtime.test.ts` was removed in abd9fa0), and it was rerun on 4.0.1. Effect
4.0.0 moved the workflow modules from rc.117's `effect/unstable/workflow` to `effect/workflow`,
so D3 serves `effect/workflow`. A temporary `effect/unstable/workflow` alias was kept until
Collie 0.42.0 as a time-boxed exception to ADR-0028's "No aliases"; that alias has since been
removed, and D3 now refuses `effect/unstable/workflow` and its submodules with what replaces
them. The upgrade found a fifth upstream behaviour, below.

**Amended 2026-10-29: Effect 4.1.0.** The proof was rerun on 4.1.0, from source and against
the compiled executable, and the six behaviours below still hold. D2's two settings keep
their names and their upstream defaults; 4.1 adds `runnerJoinDebounce`, left at its default
of zero. A state directory a 4.0.1 host wrote is read as it is:

- A workflow's execution id and idempotency key are the same `makeHashDigest` in both
  releases, the first 16 bytes of SHA-256 as hex, so behaviour 5 does not recur.
  `test/engine.test.ts` pins one execution id to the value 4.0.1 derived.
- Every `CREATE` and `ALTER` statement in `cluster/SqlMessageStorage.js` and
  `cluster/SqlRunnerStorage.js` is unchanged.

4.1 removed `effect/Crypto` and took crypto out of the platform's services, so the runner is
given `Digest` itself. D3 serves `effect/crypto` beside `effect/workflow`, and refuses
`effect/Crypto` with what replaces it, so a module that still imports it is told why it
will not load.

**Amended 2026-11-02: a seventh upstream behaviour.** Three first-attempt Flakes on master
(#240) found one more, below as 7: an answer the engine has not processed yet is read early,
and still wakes the Run later.

**Amended 2026-11-24: Effect 4.1.5, and no patch.** The proof was rerun on 4.1.5
(`test/engine.test.ts`, `test/child-execution.test.ts`, `test/resume.test.ts` and the
release-set scenarios) and the seven behaviours below still hold. The three runtime packages
move together, as the Consequences say. A state directory a 4.1.4 host wrote is read as it
is: every `CREATE` and `ALTER` statement in `cluster/SqlMessageStorage.js` and
`cluster/SqlRunnerStorage.js` is unchanged, and `ShardingConfig`'s fields are the same set.
The upgrade also took away Collie's checked-in `effect` patch: 4.1.5 guards a conditional
activity reset itself, locking the expected reply before it mutates, so the interrupt that
parked an attempt no longer replays and the ones that arrived later still reach the attempt
that resumes (behaviour 8, below). None of that is Collie's code any more.
`tools/migrate-effect.ts up|down` proves the move both ways, each time installing a throwaway
copy's lockfile and running the regression test there: one of this tree, one of the
merge-base's.

A workflow will be a TypeScript file an author writes, outside this repository, and Collie
will run it. That means Collie either builds durability, replay, suspension and recovery,
or it uses Effect's. This says it uses Effect's, records exactly which settings that takes,
and records the six upstream behaviours the proof found rather than assumed.

## Decision

**D1. Effect's workflow engine, not Collie's.** `Workflow`, `Activity` and
`DurableDeferred` are the vocabulary; `ClusterWorkflowEngine` over `SingleRunner` over
`@effect/sql-sqlite-bun` is the backend. Collie owns the domain — which module, which
generation, which run — and none of the execution. There is no Collie interpreter, no step
vocabulary and no second scheduler.

**D2. Two settings are not the defaults, and both are about recoverable work.**

| Setting                     | Collie | Upstream default | Why                                                                                                                                                             |
| --------------------------- | ------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preemptiveShutdown`        | false  | true             | A host told to stop must not take a running workflow down with it. What it was doing finishes; what is left is the next host's.                                 |
| `entityRegistrationTimeout` | ∞      | 1 minute         | A workflow whose module is missing has no entity to receive its messages. Failing them after a minute turns "the file is not there yet" into a terminal result. |

Amended 2026-10-07: the finishing is bounded. A host gives running steps five seconds after
a stop signal and then exits, because upstream waits on each step and one that never yields
kept an old host — and its lock — alive past every client that tried to replace it.

Extended by [ADR-draft-one-runner-holds-one-shard](draft-one-runner-holds-one-shard.md): a
third setting, `shardsPerGroup` 1 against upstream's 300.

Extended by
[ADR-draft-a-check-ends-with-the-host-that-runs-it](draft-a-check-ends-with-the-host-that-runs-it.md):
a host whose lock goes, or whose watched process exits, is bounded by the same grace.

**D3. The binary serves the SDK to the module it loads.** An external file's `effect`
resolves from its own directory — a second copy, whose `Effect.succeed` builds values this
process's runtime does not recognise and whose service keys are not the host's. A Bun
runtime plugin serves `effect`, its submodules, `effect/workflow`'s submodules and
`collie/native` from the binary's own bundle, so what the module imports is what the host is
running. The author's directory still holds an `effect` — that is where their declarations
come from, which is exactly why serving the bundled one has to win.

**D4. A load is a generation, not a reload.** Loading an entry mints an opaque registration
name of its own (`proof@1`, `proof@2`), and that name is persisted with the run. New work
goes to the newest generation; a run keeps the one it started on, because the registration
name is the tag its executions are stored under. A restart reconstructs every recorded
generation from the module **as it is now** — not from anything kept.

**D5. A generation is staged as a copy, because Bun's module registry has no
invalidation.** Re-importing an entry under a new query does re-read the entry, but its
`./helper.ts` resolves to the path already cached, so an edited helper stays invisible.
Each generation is copied into `<state>/generations/<name>` and imported from there. The
directory is wiped when a host starts: it is a cache of this host's lifetime, never the
archive a past run is recovered onto.

**D6. Registrations are built in the host's scope.** They outlive the command that asked
for one and are finalized when the host goes.

**D7. A hold is read at a boundary, never inside an Activity.** An Activity's result is
durable and replay hands back the answer from the attempt that first ran, so a hold read
inside one could never be released. A resumable stop is the mirror: the wait Activity
suspends its **own** `WorkflowInstance`, not the run's, because suspending the enclosing
workflow from inside an Activity abandons it rather than parking it. Setting the flag is
not enough — a run parked on its decision has nothing that would make it read the flag, so
stopping wakes it and the wait suspends itself.

**D8. The typechecker is provisioned with the embedded Bun.** `BUN_BE_BUN=1` makes the
compiled executable the `bun` CLI, so `bun install` and a compiler run need neither Bun nor
Node on the machine. The author's directory gets a `package.json` pinning `effect` to the
host's version, a `tsconfig.json` mapping `collie/native`, and the declarations themselves.
Existing files of an author's are never replaced. Nothing to install with and no compiler
yet is `toolchain_unavailable`, said out loud — never a module reported as fine.

## What upstream actually does

Six things the proof measured rather than assumed, and a seventh a Flake found. Each is a test.

1. **Registering a name twice keeps the first.** It does not fail and it does not replace:
   the second registration is silently ignored. So duplicate registration is not a reload
   API and not a refusal a host can rely on — hence D4.
2. **A completed Activity comes back across a process boundary.** The launch runs once
   however many hosts, holds, stops and resumes the run passes through.
3. **A pending `DurableDeferred` survives a kill.** A host killed with `SIGKILL` mid-run
   leaves the work suspended rather than failed, and the next host finishes it.
4. **Interruption is not promised.** Nothing here relies on native interrupt being prompt,
   terminal in every state, or resumable. Stop and hold are durable flags the workflow
   reads; what they suspend, it suspends itself.
5. **A derived execution id is not stable across Effect releases.** 4.0.1 derives a
   workflow's execution id from its payload differently from rc.117 (Effect-TS/effect
   #8455), so a parent resumed after the upgrade that derived its child's id again would run
   a finished child a second time. A child is resumed under the execution Collie recorded
   for it instead (`test/child-execution.test.ts`). Going back is not covered: Collie 0.40.0
   and earlier derive the id again, so none of them may take over a state directory with
   Runs in flight whose children a 4.0.1 host started. The cluster's and workflow engine's
   SQL tables are identical between rc.117 and 4.0.1, so a database an rc.117 host wrote is
   read as it is: every `CREATE` and `ALTER` statement in `cluster/SqlMessageStorage.js` and
   `cluster/SqlRunnerStorage.js` was compared between the two packages.

6. **Suspension interrupts the current fiber.** An Activity suspends its own instance.
   `Effect.race` waits for success and can swallow that interruption while the stop side
   keeps waiting. `Effect.raceFirst` lets it reach the enclosing Run. The same-host
   collection regression in `test/agents.test.ts` proves suspension, reconciliation,
   attempt two, and reuse of the original launch without restarting the engine.

7. **An answer the engine has stored but not processed is read early, and wakes the Run
   later.** A Run that awaits a `DurableDeferred` whose completion is still waiting in
   storage takes it and goes on. Processing that completion afterwards still preempts the
   Run, or resumes whatever park it reached next, and a park made inside an Activity runs
   that Activity again. So `answerDecision` completes a question only once its Run has
   stopped to wait on it. The baseline scenarios that answer before the Run awaits are the
   test.

8. **A guarded Activity reset drops the interrupts the parked attempt saw, and keeps the
   later ones.** `clearReplies` with `expectedReplyId` locks and checks the expected reply
   before it mutates, so a stale reset changes nothing; a matching one deletes the replies
   and the interrupt rows that reply stamped, and leaves the interrupts that arrived after
   it for the next attempt. `test/effect-sql-reset.test.ts` holds both halves, and
   `test/resume.test.ts` with `test/core-resume.test.ts` the resume that follows.

## What this does not decide

The shape of the public module contract, where a user's workflows live, typed inputs,
cards, and converting the five Markdown workflows. `collie native` is a fixture host for
this proof: one process, one state directory, one client, and a JSON line each way. The
host Collie ships is [ADR-0015](0015-one-local-host-owns-a-state-directory.md), which runs
the same registry for as many clients as ask.

## Consequences

- The dependency set moves together — `effect`, `@effect/platform-bun` and
  `@effect/sql-sqlite-bun` at one version — and an upgrade rechecks this proof.
- `bun run test` carries about two minutes of real subprocesses and SQLite files. The
  questions being asked have no answer in an in-memory engine.
- `COLLIE_TEST_BINARY=$PWD/bin/collie bun test test/engine.test.ts` runs the same proof
  against the compiled executable, which is the one that matters.
