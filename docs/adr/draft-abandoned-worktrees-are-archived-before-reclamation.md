# Abandoned worktrees are archived before reclamation

**Status: draft.** Amends [ADR-0045](0045-collie-removes-what-it-made-once-nothing-needs-it.md)
(D1, D4, and D5).

## Context

On long-running Hosts, two classes of state accumulated without bound under ADR-0045:

1. **Defunct `collie_agents` rows:** legacy `herdr 1` rows (whose backend is not `"core"`) and dead
   `core` rows for settled or retired Runs remained in `collie_agents` indefinitely. Every call to
   `collie doctor` and `collie_installation` listed every legacy row verbatim, bloating
   `collie_installation` output past tens of kilobytes.
2. **Abandoned Collie-created `kept` Worktrees:** checkouts whose Run stopped, failed, or left a
   branch on the remote without an open Merge Request—or held uncommitted or unpushed changes—never
   met ADR-0045's strict **Settled** criteria. Thousands of dead Worktrees accumulated on disk,
   bloated `collie_installation` listings, and prevented `retentionSweeper` from retiring archived
   Tasks whose checkouts still existed on disk. Meanwhile, `retentionSweeper` still used a 365-day
   constant instead of ADR-0045 D5's 30-day policy.

## Decision

### 1. Automatic reclamation of defunct `collie_agents` rows and bounded `doctor` reporting

A dedicated `registeredAgentsSweeper` (`src/cleanup.ts`), wired into the Host's 10-minute Cleanup
sweep (`src/host.ts`), reclaims rows in `collie_agents` that match any of three rules:

- **Orphaned rows:** rows whose `runId` no longer exists in `collie_runs`.
- **Settled or archived legacy `herdr 1` rows:** rows where `incarnation.backend !== "core"` whose
  Run has settled or whose Task is archived.
- **Dead `core` rows:** rows where `incarnation.backend === "core"` whose Run has settled or
  archived, whose terminal is absent from `herdr.agentList()`, whose registration timestamp is
  strictly earlier than the listing timestamp (`entry.at < listedAt`, the listing race-guard), and
  whose latest activity (`max(entry.at, run.finished)`) is older than the 1-hour idle grace TTL
  (`REGISTERED_AGENT_GRACE_MS`).

If `herdr.agentList()` fails, no `core` row is pruned. Live rows and rows for active Runs are
always preserved. Every removal re-checks eligibility at removal time and deletes only the exact
`(agent, runId, paneId)` match.

`collie doctor`'s `herdr 1` check (`onHerdrOne` in `src/doctor.ts`) remains strictly read-only.
When more than 5 legacy rows exist, it prints the first 5 entries followed by `"…and M more"`.

### 2. Safe snapshot-then-reclaim for long-abandoned Collie-created Worktrees (Amends D1 and D4)

Collie introduces configurable abandonment TTLs (`config.json` defaults:
`worktree_abandon_clean_days = 14`, `worktree_abandon_dirty_days = 30`). A Worktree that normal
settlement keeps becomes eligible for abandonment reclamation only when **all** of the following
hold:

- `created_by_collie === true` with a verified `made_at` timestamp matching `.git` on disk;
- No live Run (`running` or `waiting`), no live agent or unlisted server, no active Check, and no
  open Merge Request is associated with the Worktree or branch;
- It is not a repository main checkout (`.git` directory), Collie's plugin root, the Host's `cwd`,
  or a non-Collie Worktree.

Abandonment age is measured from the latest of `worktree.made_at` and associated Runs'
`finished`/`created` timestamps.

- **Clean, pushed abandoned Worktrees** past the 14-day TTL are removed cleanly with
  `git worktree remove -- <path>` (without `--force`) and `git branch -d -- <branch>`.
- **Dirty or unpushed abandoned Worktrees** past the 30-day TTL are **first** snapshotted into a
  self-contained recovery archive under `${stateDir}/worktree-archives/<slug>-<timestamp>/`:
  - `bundle.git` — created via `git bundle create <bundle> HEAD --not <remotes>` when unpushed
    commits exist;
  - `working.patch` — tracked staged and unstaged changes via `git diff HEAD --` when present;
  - `untracked.tar.gz` — untracked non-ignored files listed via
    `git ls-files --others --exclude-standard -z` and archived via `tar` when present;
  - `manifest.json` — JSON record of the original repository path, branch, `HEAD` SHA, Run and Task
    IDs, creation and archive timestamps, reason, included files, and copy-paste restore commands.

Before removing a dirty or unpushed Worktree, Collie verifies the archive: `git bundle verify --`
for `bundle.git`, non-empty file check for `working.patch`, `tar -tzf` for `untracked.tar.gz`, and
schema decoding for `manifest.json`. If creating or verifying any part of the archive fails,
removal aborts and the Worktree stays untouched on disk.

Only after verification succeeds does Collie remove the Worktree with
`git worktree remove --force -- <path>`. Collie never creates or mutates refs, tags, or stashes in
the source repository (it does not run `git branch -d/-D` on archived dirty/unpushed checkouts).
The archive path is recorded in `cleanup.jsonl`.

### 3. Archive expiry, Task retention reconciliation, and bounded `collie_installation` (Amends D5)

- A companion `worktreeArchivesSweeper` removes `${stateDir}/worktree-archives/` entries 30 days
  after their `archived_at` timestamp (falling back to directory mtime).
- `retentionSweeper` uses ADR-0045 D5's 30-day retention window (`RETAIN_MS = 30 * DAY_MS`,
  replacing `365 * DAY_MS`). Because `worktreesSweeper` runs before `retentionSweeper`, reclaiming
  abandoned Collie Worktrees unblocks Task retirement.
- `collie_installation` summarizes `kept` items grouped by `(kind, reason)` with counts and capped
  samples (`cleanupSummaryLines`), while `collie cleanup` continues to list every individual entry.

## Consequences

- `collie_agents` stays bounded automatically and `collie doctor` remains read-only and compact.
- Long-abandoned Collie Worktrees drain automatically without silently destroying uncommitted or
  unpushed work and without mutating operator repository refs.
- Operators have 30 days to restore any reclaimed dirty or unpushed Worktree from its recovery
  archive using the commands in `manifest.json` and the path logged in `cleanup.jsonl`.
