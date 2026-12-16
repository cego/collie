# A Task is planned in its own chat and handed to Collie from its spec

**Status: draft.** Decided by the spec step of run-e5ab2d4e, slice 9 of the Collie Desktop
redesign (inventory draft A11). Amends **Task chat**, **Hand-off**,
[ADR-0002](0002-plan-artefacts-live-in-the-run-directory.md) and
[ADR-0062](0062-an-agents-question-is-asked-on-its-run.md). Builds on
[ADR-draft-desktop-holds-several-terminals](draft-desktop-holds-several-terminals.md), which slice 8 adds: the
Task chat as a Claude Code session in a core terminal on the Task's host, opened by
`task_chat`.

## What was true before

As of `cego/collie@409875f3f`:

- **A Task can exist before any Run, but cannot be planned there.** `create_task` queues a
  Task from an instruction (`src/actions.ts`). The Task chat runs in a checkout a Run made,
  or in the Task's own folder in the state directory, which holds no code.
- **A Task spec exists, but nothing starts a Run from it.** `task_edit_spec` and
  `task_adopt_plan` write revisions of one markdown text with its tickets
  (`src/task-context.ts`, `src/task-spec.ts`). Only the Plan view reads them. A Run builds
  from a plan directory, a Linear issue or a description.
- **Build questions go to the planner Run.** The Hand-off names the pane of a live planner in
  the Run's Lineage (`askRouteTo` in `src/handoff.ts`). A Task chat is not a Run, so it is
  never named, and nothing can deliver to it.
- The human's loop (BRIEF.md, Addendum 2) is to plan with a coding agent in a terminal
  outside Desktop, hand the plan to Collie, then review and test.

## Decision

**D1. A Task is planned in a planning checkout.** `task_chat` takes an optional
`workspace`, read as an agent's start reads it (ADR-0033): a checkout's path, its directory
name under the Projects root, or `projects-root`.

- **A named checkout** gets a planning checkout when the Task has no Run checkout on disk.
  This is a git worktree of that checkout, detached at its remote default branch's head, in
  the Task's own folder in the host's state directory.
  - It is never on a branch, so it is never part of the Task's **work**.
  - The host records which checkout it was cut from.
- **`projects-root`** runs the chat at the Projects root, as a `plan` Run started from the
  Home is rooted (ADR-0033).
- **Without `workspace`**, `task_chat` does what slice 8 built.
- **New Task in Desktop** takes the human’s goal and opens the Task’s chat for planning.
  It defaults to the live Project in view and its Machine, or to the live local Machine,
  then another reachable Machine, with the Task in Unsorted. A selected Project’s
  repository defaults to its one matching checkout on that Machine when there is exactly
  one. The Projects root is the default in the other cases and can always be chosen.
  The human can change the Machine, Project and checkout before creating the Task.

**D2. The Task chat writes its plan to the Task spec.** Its prompt tells it to keep the plan
with `task_edit_spec`, in the form the Task spec's ticket reader takes:

- an Objective and a Done when;
- a `## Tickets` section, with one `### NN Title` per ticket;
- in each ticket, a `**Repo:**` line, a `**Blocked by:**` line where one applies, and its
  acceptance criteria.

Desktop's plan panel reads the spec. It never reads the chat's pane (ADR-0044 D3).

**D3. The host says whether a Task's plan is ready.** `TaskView` gains an optional
`handOver`, derived once on the host from the facts it already holds:

- the current spec revision;
- its ticket and criterion counts;
- `missing`, in plain words: no spec yet, no tickets, a ticket with no acceptance criteria,
  a ticket that names no repository, or open questions on the Task (unanswered challenges,
  open Decisions);
- the Run already started from that revision, if there is one.

A plan is ready when `missing` is empty. Desktop decides nothing from the spec's text, so
the board and the plan panel cannot disagree.

**D4. `task_start` starts a Run into the Task from a revision of its spec.** It takes the
Task, the revision the caller saw, a Workflow whose launch Input is a work source (`implement`
by default), its other inputs, and an optional `workspace`.

- **The plan directory.** The host writes the revision out once as a plan directory in the
  Task's folder: `SPEC.md`, then `issues/NN-<slug>.md` per ticket. Nothing rewrites it. The
  Run's work-source Input is that directory.
- **Amends ADR-0002.** This plan directory belongs to the Task, not to a Run: it is the one
  exception to plan artefacts living in the Run directory. A Run started from it reads it in
  place and never copies or moves it, so a second Run from the same revision reads the same
  directory.
- **The start itself** goes through the same start as `start`, with the Task named. So it
  is placed and admitted as any start is, and stays inside the Task.
- **`workspace`**, when it is not given, is the checkout the planning checkout was cut from,
  or `projects-root`.
- **Refusals.** `task_start` refuses:
  - a revision that is not the current one, naming the current one;
  - a plan with anything `missing`, naming it;
  - a Workflow with no work-source launch Input.
- The CLI's `collie task start` and chat's `collie_do` take the same action (Invariant 1).

**D5. An agent's hand-over waits for a human's yes.** A `task_start` taken through the
`agent` door is not carried out. It is recorded as a Proposal that names the Task, as an
**Escalation** is:

- it never expires;
- it puts the Task in **Needs you**;
- only a human's yes confirms it (`desktop`, `cli`, or chat carrying the human's words from
  that turn);
- its action carries the revision, so a yes given after the spec moved is refused.

Chat that does not carry the human's words is treated as an agent here too. The harm this
names (Invariant 1): an agent that sends a plan it wrote to be built skips the human's
reading of what will be built (mk, 2026-12-08). An agent may prepare a hand-over this way,
and the Project Manager does so in slice 11.

**D6. Build questions come back to the Task chat.**

- **`task_chat` takes an optional `text`.** The host delivers it to the Task chat's agent
  through core's agent prompt, as a Delivery to a Run's agent is sent. Where the actor is an
  agent, the sender line of ADR-0058 D4 goes first. If no Task chat is live, one is started
  first, seeded from the Task context.
- **The Hand-off names the Task chat while it is live,** and names a live planner in the
  Lineage after it. It tells the agent to ask there, and the Task chat's answer comes back
  through `collie_do deliver` to the Run.
- **Amends ADR-0062.** An agent's question the plan does not cover goes to its Task's live
  Task chat first. A question asked with the harness's own question tool is still asked on
  its Run, as a Decision.
- **Plan review comments sent while the Task is planning** go to the Task chat by the same
  `text`. "Approve" in the plan reader is Hand to Collie.

**D7. One decision, everywhere: no new record.**

- **One record.** A Task's open Decisions are the Run's questions and the Task's Proposals.
  Every view reads the same board stream.
- **One answer.** The `answer` and `confirm` RPCs answer them, and chat's `collie_do` does
  too.
- **Beside the Task chat**, Desktop shows them with the card's own decision component. An
  answer given in any place clears every place.

**D8. It ships beside today's app.**

- `TaskView.handOver` is optional, and the board protocol stays at 5.
- `task_start`, and `task_chat`'s `workspace` and `text`, are new. An older host refuses
  them. Desktop then opens the new Task's chat with slice 8's `task_chat`, without
  `workspace`, so the Task still has a Task chat, and shows today's Task page without Hand
  to Collie.

## Glossary

- **Task spec** is added.
- **Hand-off**, **Escalation** and **Plan directory** are amended.
- **Task chat** gains: "Opened before any Run, it plans in a planning checkout, or at the
  Projects root, and writes its plan to the Task spec. Questions from the Task's build are
  delivered to it while it lives." This lands on top of slice 8's amendment of the same
  entry.

## Considered options

- **Hand to Collie as `start` with a magic `plan` value naming the spec.** Every reader of
  a work source would learn a second address. A plan directory written out once per
  revision is the form `implement` already reads.
- **Readiness computed in Desktop.** The card and the plan panel would each derive it, which
  is the two-derivations risk the inventory names. The host has the spec, the posts and the
  Decisions.
- **Place New Task's checkout with the routing model call.** The words of a new Task are a
  goal, and ADR-0033 roots a goal at the Projects root. A wrong guess would cost more than
  choosing a checkout by hand.
- **Forbid agents `task_start` outright.** That would be ceremony. A Proposal keeps the
  Manager's preparation and the human's one click.

## Consequences

- A Task goes from words to a built merge request inside Desktop: New Task, its Task chat,
  Hand to Collie, then Review & test.
- A Run started from a spec has no planner Run in its Lineage. Its questions reach the human
  through the Task chat, or as Decisions on its Run.
- Planning checkouts stay on disk until something removes them. Nothing does in this slice.
