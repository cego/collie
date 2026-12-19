# Agents collaborate on Threads

**Status: draft.** Decided by the plan of Task task-2be1433b and built by run-ad54563b.
Amends [ADR-0058](0058-an-agent-speaks-to-another-as-itself.md): an agent still speaks as
itself, but it asks on a Collaboration Thread rather than with a `deliver`.

## What was true before

As of `cego/collie@db8a6c40` (1.3.0), an agent had three ways to ask, and none of them
waited for an answer:

- **`task_post` to the Project Manager.** The Task's briefing told every Run to post its
  questions on the Task with `task_post`, and the Manager prompt to answer a consult there.
  The asking agent was never woken by the answer; it carried on, or ended its turn idle.
- **`task_chat` with `text`.** An implementer was told to ask its live Task chat by having
  Collie type its words into the chat's pane under a sender line (`src/handoff.ts`). The
  chat answered with `collie_do deliver`. Nothing recorded the question as open, and a
  human typing in that pane had their input interleaved with the agent's.
- **`deliver` to a live planner.** `askRouteTo` gave the planner's Run and agent and told
  the implementer to steer it. A planner that had gone, or never answered, left the
  implementer waiting on nothing.

Nobody was reminded to answer, nothing climbed to the human when an answer did not come,
and a reply that amended the plan did not reach a running Implement's upcoming tickets.

## Decision

**D1. One protocol, six flat tools.** An agent asks on a **Collaboration Thread** the
Task's owner host keeps in `host.db`, in two relational tables with ROWIDs,
`collie_threads` and `collie_thread_messages`, read as `seq > lastSeq` deltas
(`src/collaboration.ts`). The tools are `collie_ask`, `collie_reply`, `collie_escalate`,
`collie_notify`, `collie_threads` and `collie_delegate`, with the same validation and host
executor over MCP and the CLI (`collie ask` …). Their schemas never change between turns,
so the tool list keeps its place in a harness's prompt cache.

**D2. The asker waits, briefly and then durably.** `collie_ask` waits inline for up to
two minutes for an answer. Unanswered, it returns `waiting`, and the asking step is
`waiting_on_thread`: its Output reminder and idle clock stop, and the reply wakes it with
a Delivery.

**D3. A target is logical, and climbs an authority ladder.** `task` is the live Task chat,
else a live planner in the asker's lineage, else the closed Task chat resumed; `pm` wakes
the Project Manager at once, past quiet hours, unless it is `paused`; `human` opens a
Decision linked to the Thread. A Task in no Project skips `pm`. A peer `run:<id>` must be
in the asker's Project, and a settled one is refused rather than waited on.

**D4. A reply is enforced by events, never a clock.** A recipient that goes idle owning an
unanswered, delivered Thread is reminded once, naming it. Idle again, the turn times out
and the Thread climbs one rung (`task` → `pm` → `human`), or a peer's returns
`timed_out` to its asker. Only core's `working` → `idle` events drive this, so the host
keeps no polling clock for it (`collie/no-host-clock`).

**D5. Caps bind everyone, and locked grants stay the human's.** A Thread holds 6 turns and
2 hops; delegation nests 2 deep with 4 helpers at once per Task. A breach of turns, hops or
depth goes to the human with the Thread; too many helpers is refused. `merge_default`,
`release` and `stage` are answered only by the human, whoever replies.

**D6. A reply can carry its Decision and its plan.** `collie_reply` records a `decision`
on the Task, or a `spec_revision`, in the same transaction as the reply. A revision is
diffed with `compareSpecs`, the diff goes to the asker, and each live Implement Run of the
Task reads the changed upcoming tickets; a ticket already started is never changed.

**D7. Delegation is a helper Run.** `collie_delegate` starts a `helper` child Run in the
caller's Task on a Thread with its parent: `read-only` by default, in a detached worktree
seeded with the caller's uncommitted changes, or `isolated-worktree` for edits. It reports
with `collie_reply` or its Output, then closes, and the host ends every helper of a parent
that settles.

**D8. Caching is configured and then observed.** The `cache_ttl` setting is `long` (1 hour)
for the Project Manager, Task chats and Runs and `short` (5 minutes) for helpers, applied at
launch to Claude, Pi and OpenCode and never over an operator's own setting; Codex and
Antigravity keep their providers' defaults. The usage ledger reads Claude's
`ephemeral_1h_input_tokens` and `ephemeral_5m_input_tokens`, and an agent's effective TTL is
what was observed, else what was configured, else 5 minutes. Warm batching and resuming a
closed Task chat use 0.85 of it, in place of a fixed five-minute window.

**D9. Threads stay canonical on the owner host.** A Machine that does not own the Task
sends its Thread calls over the peer link (ADR-0057), under idempotent request ids kept in
an outbox and replayed when the link returns; the owner's replies wake the remote asker.

**D10. The old ways of asking are gone; steering stays.** The briefing, the Hand-off, the
Task chat's prompt and the Manager's prompt name the Thread tools. An agent, the Project
Manager included, that sends `task_chat` with `text` is refused and pointed at
`collie_ask`; a human's text still goes as typed. `deliver` and `run steer` remain how a
human or the Project Manager steers a live Run. A Run's agent, a Heal's included, is refused
them and pointed at `collie_ask` and `collie_notify`; a Heal tells the Run it heals with
`collie_notify` on a Thread it opens, and may ask or notify no other Run, continue no other
Thread and name no other Task, Project or grant. A chat that has no human's words for the
turn is refused `deliver` and `task_chat` text too, since only the human's words may be
typed into a working agent's pane. A chat's words are its own turn's: each chat, Home or
Task, keeps the prompt its human typed for that session until the turn stops, and a turn
Collie or the harness injected carries none, so a Task chat relays its own human's steering
and never borrows the Home chat's. Claude's hooks and Collie's Pi extension report the
turn; a Codex, OpenCode or Antigravity chat reports none, so it is refused steering and the
human steers from Desktop or the CLI. A shell a chat started speaks as that chat, not as a
person at the CLI. Collie's own Thread and notify prompts in a Task chat are
never kept as the human's notes. A Thread's turn still reaches its recipient under
ADR-0058's sender line, which names the sender and no longer tells the recipient to answer
with a `deliver`.

**D11. Built on what Collie already runs.** The `Collaboration` service is an Effect
`Context.Service` over `@effect/sql-sqlite-bun`, with `Deferred` and `Effect.timeoutOption`
for the inline wait, `PubSub` for Thread and Task Room fan-out, `Queue` for warm batches and
held Task chat questions, `Semaphore` for caps, and `effect/Cache` for effective TTLs. No
dependency was added.

## Consequences

- An agent's question is a record the board, Desktop's Task Room and `collie threads` all
  read, and it is answered or climbs to the human; it is never lost in a pane.
- A human typing in a Task chat is not interrupted: held questions wait on a badge.
- An agent whose prompt still says `task_chat` with `text` is refused with where to ask.
- Old `task_post` consults are not turned into Threads.
