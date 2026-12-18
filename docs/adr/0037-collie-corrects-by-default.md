# Collie corrects drift by default

**Status: accepted, amended 2026-12-18.** In effect for Collie-owned `herdr-core` loop
incarnations (with no external human input) and harnesses with
filtered external-submission hooks (`claude`, `antigravity`). Non-core incarnations on
harnesses without filtered hooks (`codex`, `opencode`, `pi`) still require
`exclusive_steering`.

The `auto_correct` grant is on for every Run, so that the only thing between a Run and a
boundary correction is a gate that defers to somebody. Every other grant stays off.

## What was true before

`DEFAULT_AUTHORITY` turned every grant off, and on the live host 32 of 32 Intents had
`auto_correct: false`: no human had ever typed `run intent authority <run>
auto_correct=true`. No correction was ever sent. Even with the grant none would have been
on Claude, the harness every Run uses, because `decideCorrections` also needs proven
attribution or `exclusive_steering`, and Claude's attribution was unproven.

A safety feature that waits for a per-Run grant nobody gives is one that never runs.

## Decision

**D1. `auto_correct` is on by default.** `DEFAULT_AUTHORITY.auto_correct` is `true`, so a
Run seeded without workspace defaults has the grant. A workspace defaults file that says
`auto_correct: false` keeps it off. A defaults file stores the whole authority, so one
written by an earlier build through `run intent defaults` or chat's `update_defaults` says
`auto_correct: false` without anyone having asked for it, and keeps it off too; turn it on
with `run intent defaults set-authority auto_correct=true`.

**D2. Every other grant stays off.** `now_allowed`, `interrupt_allowed`, `stop_allowed` and
`exclusive_steering` are `false` by default, and no grant is ever inferred from repository
content or worker output.

**D3. Every gate stays.** `decideCorrections` is unchanged: a hold, a manual override, a
correction in flight, the bound and the attribution gate each still refuse on their own.

**D4 (amended 2026-12-18). Boundary correction eligibility and `Manual override`.**
Collie-owned `herdr-core` loop incarnations (`backend: "core"`) with no detected external
human input — and harnesses whose external-submission hook
reliably filters Collie-injected and harness-injected turns (`claude` via
`UserPromptSubmit`, `antigravity` via `PreInvocation`) — are eligible for automatic
**boundary** Drift Corrections by default without requiring `exclusive_steering`.
`CAPABILITIES.*.attribution` in `src/steering-caps.ts` remains strictly a record of live
`tools/steering-live.ts` probe results and is not claimed without a recorded probe.
Whenever external human input is detected on an incarnation (via filtered hooks on `claude`
and `antigravity`, or unattributed `herdr-core` turns on `codex`, `opencode`, and `pi`),
Collie records `manual_override` on that incarnation's steering ledger and immediately
halts automatic boundary Corrections on it until `collie run clear-override`. Passively
viewing or attaching to a pane without typing does not trigger `manual_override`. Non-core
incarnations on harnesses without filtered external-submission hooks still require
`exclusive_steering`.

**D5 (added 2026-12-18). Host attribution.** Every Drift Correction delivered by the Host
through `Agents.correct` is stamped with `actor: { origin: "host" }` on its delivery ledger
line so `collie_report` steering telemetry accounts for host-initiated Corrections under
`host`.

## Consequences

- Boundary Drift Corrections fire by default on Collie-owned `herdr-core` loop incarnations
  and filtered-hook harnesses, using the fixed template and only at work boundaries (`now`,
  `interrupt`, and `stop` remain off by default).
- A human who types into a pane triggers `Manual override` and
  stops automatic Corrections for that incarnation until `collie run clear-override`;
  passively viewing a pane does not.
- Host-initiated Corrections appear under `origin: "host"` in `collie_report` steering
  telemetry.
- After `max_corrections_per_constraint` (2) corrections, a report is escalated to the
  human.
- Opting out is `run intent authority <run> auto_correct=false`, or a workspace default.
