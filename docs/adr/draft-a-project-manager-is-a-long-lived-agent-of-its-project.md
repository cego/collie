# A Project Manager is a long-lived agent of its Project

**Status: accepted, to be built.** The design's A5. It supersedes the reading of
[ADR-draft-a-projects-board-and-chat-share-a-scope](draft-a-projects-board-and-chat-share-a-scope.md)
that makes the Project chat Desktop draws the Project's Manager, wherever the Project's
host serves one. Its wake policy is
[ADR-draft-news-wakes-the-project-that-owns-it](draft-news-wakes-the-project-that-owns-it.md)
D6–D11.

The operator ran each Project from a long Claude Code thread in a terminal of their own,
kept current by a cron, because nothing woke it when a Run in its Project halted, asked or
finished. Collie's own Project Manager was the Project chat: a Flock chat focused on one
Project, drawn by Desktop with a prompt saying it is that Project's Manager. It lived on
the operator's computer and stopped when Desktop closed. Its harness and model were that
computer's chat setting, it had no fallbacks, and it compacted a long context instead of
starting clean from its handover. Nobody could see whether it was asleep, working or
waiting, or what it cost.

## Decision

**D1. Every unarchived Project has one Manager, on the host that keeps the Project.** It is
a harness's own TUI in a core terminal named `collie-manager-<project id>`, carrying core
labels that name the Project, so the host finds it in core's roster and never starts a
second. It runs in the Project's own folder under that host's state directory and edits no
code. It is launched through the harness adapters a Run's agent is launched with, so every
harness a Fallback chain may name can carry it, with Collie tools over MCP as its reach and
the operator's profile ([ADR-0060](0060-a-managed-agent-runs-with-the-operators-profile.md)).
It is never Collie's own agent loop. Its prompt is a prompt file Collie ships, carrying the
Project and the rules of D4. Desktop shows its terminal as any pane, and anyone can attach
with `hc attach`.

**D2. It starts lazily and ends with its Project.** Its first wake or open starts it; no
loop keeps it alive, and it is not one of the Home's `keepTerminals`: a Manager whose
terminal ended waits for its next wake. Opening it again reaches the same terminal.
Archiving the Project ends its terminal ([ADR-0059](0059-a-stopped-agent-is-stopped-where-its-turn-runs.md));
a restored Project's next wake starts it again.

**D3. Its Collie calls are an agent's, carrying its Project.** Each call is recorded as an
agent with the Project's `project` actor field
([ADR-0039](0039-every-operation-records-who-asked.md)), so `outsideAuthority` bounds it
to its Project's Tasks and the audit names it as that Project's Manager.

**D4. What it does on its own, and what waits (the operator, 2026-12-08 and 09).** It
starts work, follows up, heals, answers Run questions and keeps going past usage limits
without asking. It never archives a Project, never merges into the default branch, and
never releases or stages
([ADR-draft-a-merge-request-is-released-on-a-humans-go](draft-a-merge-request-is-released-on-a-humans-go.md)).
A Project description edit and a hand-over are Proposals that wait for a human's yes, on
the paths that already exist for them. Removing a Project artefact follows that artefact's
own rule. Nothing in this ADR enforces those beyond the paths they already have.
Amended by
[ADR-draft-a-project-managers-authority-is-granted-per-project](draft-a-project-managers-authority-is-granted-per-project.md):
the first five are **Manager grants** the human may set to "Ask me" per Project, and the
rest are locked to the human.

**D5. An agent's `project_archive` is refused.** Any agent's, the Manager's or another's,
unless it carries the human's words. The concrete harm, for Invariant 1: archiving a
Project ends its Manager and sends the Project's News to the Flock chat, so an agent could
remove the oversight over its own work. A human archives as before, from any door.

**D6. It rotates instead of compacting.** A **Rotation** waits for the current turn to end,
ends the terminal with `endAgent` (ADR-0059) and starts a fresh session. Its first Delivery
is its seed: the cause, the Project handover (the commitments `collie_handover` reads) and
every News item held for it. Each rotation is recorded in the Manager's journal with when
and why. Its causes:

- `size`: at a turn's end, the context its harness's session files show has passed
  `compact_at_tokens`. Where the harness lets Collie set it, the Manager's launch puts the
  harness's own auto-compaction above that point, so a rotation comes first.
- `fallback`: before a wake, the Manager's chain (D7) picks a candidate other than the
  running one, because the running one's Subscription is Exhausted.
- `usage-returned`: before a wake, the chain picks a candidate higher in it than the
  running one.
- `setting`: the agent its settings name changed.
- `asked`: an actor asked for one (Rotate now).
- `started`: a wake or open found no live terminal.

There is no nightly rotation: it would be a host clock with no outside world behind it
([ADR-draft-the-host-works-only-when-asked-or-told](draft-the-host-works-only-when-asked-or-told.md) D14).

**D7. Its agent is a setting, overridable per Project.** `manager.agent` is one `harness`
or `harness/model` entry, checked as a `fallbacks` entry is, default `claude/opus`.
`manager.effort` defaults to `high`. `manager.fallbacks` is a list like `fallbacks`,
empty by default. All three are shared across the Flock in the Agents group
([ADR-0043](0043-a-shared-setting-is-its-latest-edit.md)). A Project may override them on
its Project record; `default` clears the override. The chain
`[the Project's override or manager.agent, …manager.fallbacks]` is judged with
`resolveWithRoom` before each wake, as a Run's agent is
([ADR-0049](0049-work-goes-to-an-agent-with-usage-left.md), "Amended: the Project Manager
falls back too"). A move is a rotation, because a conversation is held on one harness.

**D8. Its usage is read on its host.** After each turn the host reads the Manager's session
files with the readers the Run usage ledger uses, and keeps in the Manager's journal its
turns and tokens today, its current context size and events per turn (News items delivered
over wakes). Desktop's `flock-usage.jsonl` is not read: Desktop writes it for the chat it
draws and cannot see a TUI on a host. A share of the weekly window is not derivable, since
a Subscription reports a percentage used, not a capacity; the Subscription's own window
reading stands beside the Manager's tokens instead.

**D9. Its state is derived on the host.** From core's agent state and the Proposals it
raised:

- **Working**: core says its terminal is working, after a turn a human started.
- **Woken**: core says it is working after a Collie wake; the state names what woke it.
- **Waiting on you**: core says it is blocked, or it is idle and a Proposal or Escalation
  it raised waits under Needs you.
- **Asleep**: otherwise, including not started.

The Project's view carries this state as an optional field; a Desktop that finds none on a
host draws that Project's chat as before.

**D10. The seams left open.** The Manager's journal and its seed are where the next
decisions add to it. The Collie Desktop redesign's slice 12 adds the Manager's own record of what it did on the
human's behalf and the per-Project limits on it, to both the seed and the journal, without
reworking rotation. Its slice 14 adds the Manager merging a Task's merge request into a shared
branch of its Project. Until then D4 holds as written.

## Consequences

- A Project's News reaches its Manager whether Desktop is open or closed, and the operator's
  own threads and crons are no longer needed for it.
- For a Project whose host serves a Manager, Desktop draws no Project chat: one Project
  never has two Managers. Against a host without one, the Project chat stays as it was.
- A quiet Project costs no process and no turn until something wakes it.
- A rotation loses the session's conversation. What survives is what the handover and the
  held News carry, so anything the Manager must remember belongs in the handover.

## Rejected

- **The Project chat Desktop draws as the Manager.** It stops when Desktop closes and
  runs on one computer's logins.
- **Compaction.** A summary is lossy and model-written; a seed from the handover is the
  record the operator can read and correct.
- **A loop keeping every Manager alive.** An idle Project would cost a process, and the
  host would keep a clock of its own.
- **Nightly rotation.** See D6.
