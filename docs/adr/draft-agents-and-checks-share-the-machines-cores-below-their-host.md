# Agents and checks share the Machine's cores below their host

**Status: proposed** by the follow-up to cego/collie#583 (run-94f31e7e). The model is kitman's
(kitman-sh/kitman, `docs/operations/runner.md`, "Priority and the Runner's slice" and "Thread
budget").

**Amends:** [ADR-draft-new-work-waits-while-its-machine-is-short-of-memory](draft-new-work-waits-while-its-machine-is-short-of-memory.md):
its consequence "CPU is not read" becomes D1 to D5 below, and a Check waits for a slot the way D2
and D5 there have it wait for memory.

## What was true before

On vm-mk on 2026-12-07, 20 live Runs drove a 24-core Machine to load 47 to 73. The host's main
thread was then at 73 % and its answers took seconds: it shared every core with the agents and
checks it had started, at the same weight. Each check sized its thread pools to all 24 cores, and
nothing bounded how many checks ran at once.

## Decision

**D1. A Machine's effective cores** are those its host's CPU affinity allows
(`Cpus_allowed_list` in `/proc/self/status`), lowered to the lowest cgroup v2 `cpu.max` quota of
the host's cgroup and every cgroup above it. Elsewhere they are the runtime's available
parallelism.

**D2. Checks are capped.** A host runs at most `check_concurrency` Checks at once: Check passes
and `collie verify` commands, from any door. `check_concurrency` is a setting of the Machine's own,
`auto` by default, which is one Check per 3 effective cores, rounded up, at least 1 (8 on
vm-mk). At the cap, the host still starts Runs and launches agents. A new Check waits for a slot,
seen as a memory wait is seen: the card's sentence names the Machine and how many Checks run, and an
agent's Output budget does not run while its `verify` waits.

**D3. A thread budget.** Every agent Collie launches for a Run and every Check it runs starts with
`GOMAXPROCS`, `RAYON_NUM_THREADS`, `UV_THREADPOOL_SIZE` and `VITEST_MAX_WORKERS` set to one
number. A Check placed in the work slice (D4) gets max(2, floor(effective cores / the Checks
holding a slot as it starts, itself included)): 24 alone on vm-mk, 3 at a full cap of 8. It
keeps that number as others start. Sibling scopes compete for CPU time at equal weight, and
their actual shares depend on where the scheduler can run their workers. Unplaced Checks,
Measurement commands, and Run agents get the cap share, max(2, floor(effective cores / check cap)),
3 on vm-mk. Measurements start directly to collect the command's resource usage. Agents are
uncapped and can outlive the Checks running at their launch. Collie's value replaces one the
host's environment carries.

**D4. A lighter slice for the work.** On Linux with a systemd user manager, the host runs in a
scope of its own in `collie.slice`, at systemd's default weight. Run agents, Check passes, and
`collie verify` commands run in `collie-work.slice`, inside `collie.slice` beside the host, at
`CPUWeight=20`: when the Machine is
saturated the host gets five times the CPU all its work gets together, and the work still has every
core the host does not want. Each command in the work slice has its own scope with
`CPUWeight=100`. The explicit weight enables CPU weighting at the scope level. With
no systemd user manager, or on macOS, everything runs at normal weight and `collie doctor` says so
and why. The chats are the human's and are not placed in the work slice.

**D5. Checks wait for CPU.** The cap alone let suites time out on vm-mk at loads of 40 to
80 on 24 cores. Before a gate pass or `collie verify` takes a free slot, the host compares
the one-minute load average with `cpu_hold` times the Machine's effective cores. At or
above that threshold it leaves the slot free and reads again every 15 seconds. The
Machine's own `cpu_hold` defaults to 1.5 (load 36 on vm-mk). Set it to `off` to skip this wait.

The card reads `Waiting for CPU on vm-mk: load 62 on 24 cores.` The Run's log records the
reading and how the wait ended. Like a memory wait, it can be stopped and never fails a Run.
Only Checks wait for CPU. Agents still launch, and a running Check keeps its workers and runs
to completion even if the load rises.

## Consequences

- A saturated Machine slows the agents and checks, not the host's answers.
- A suite that sizes its workers from `VITEST_MAX_WORKERS` runs with as many threads as by hand when
  its Check runs alone, and with fewer as Checks share the Machine. A Check started alone keeps its
  workers when others join, so it spends more memory and context switches than its share needs. Collie's own `tools/test.ts` keeps its per-Machine test budget.
- On vm-mk, three lint Checks started with budgets of 24, 12, and 8. Across three
  30-second overlaps, the first Check got 29.4–30.3% of their combined CPU time, the
  second got 33.0–35.8%, and the third got 33.9–37.4%. With continuously runnable
  workers at the same budgets and weights, the first Check got 46.6–51.5% and the
  third got 21.6–22.9% across three samples.
- Limits on memory or IO stay the Machine owner's to set on `collie-work.slice`; Collie sets only its
  weight.
