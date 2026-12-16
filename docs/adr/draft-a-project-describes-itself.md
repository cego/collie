# A Project describes itself

**Status: draft.** Decided by the plan of run-5b4d3629 (Collie Desktop redesign, slice 1),
approved by the human on 2026-12-09. Builds on
[ADR-draft-a-projects-board-and-chat-share-a-scope](draft-a-projects-board-and-chat-share-a-scope.md),
and takes its Invariant 1 reasoning from
[ADR-draft-a-humans-standing-direction-outlives-the-chat](draft-a-humans-standing-direction-outlives-the-chat.md).

## What was true before

As of `cego/collie@88eaaa8e`:

- **A Project is a name.** Its record holds a name, a star, an archive mark and an optional
  Linear link, and `collie project create` takes only `--name`.
- **Its context is pasted into each goal.** Nothing written once reaches every Run in the
  Project, or the Project chat that manages it. What the Project is for, its links, its
  decisions and its constraints have to be said again each time.
- **Two Project texts exist, and neither says what the Project is.** **Guidance** is an
  instruction the human approved for agents, in the words they approved. The **Project
  handover** is what the Project Manager owes and is waiting for.

## Decision

**D1. A Project carries one markdown description.** The record keeps its text, a revision
counting from 1, when it was last changed, by whom (the Actor's name), and an optional prefill
source. Only the latest text is kept: who changed it before is in the audit, which records
every write under its Actor (ADR-0039). An empty text clears it.

**D2. Humans, chats, and Project Managers write it directly.** In Desktop, with
`collie project describe`, through any chat (`origin: "chat"` across all harnesses), or by a
Project Manager (`origin: "agent"`, `project` set, not a Run worker): every front door
reaches one `project_describe` executor (Invariant 2). Workflow Run workers and undeclared
doors are refused, and the refusal names the proposal route: D3.

**D3. A Run worker's edit (or an optional Manager draft) is a Proposal.** It is made with `collie_propose` and one
`project_description` action holding the whole new text and the revision it was written
against, with a rationale. It waits for the operator and never expires, as **Guidance**
does. Only an Actor that speaks for the human accepts it, as proposed or in their own edited
text: the existing `operator_only` refusal on confirm. Declining is the existing decline,
open to any Actor: a decline writes nothing, so it names no harm only an agent could cause,
and an agent may withdraw its own proposal. Proposing writes nothing.

**D4. A write that names a revision that is no longer current is refused.** A proposal
always names its base, and Desktop always sends one; the CLI and chat may leave it out. A
write or a proposal's accept whose base is stale writes nothing, and the refusal gives the
current revision, who wrote it and when. So a proposal, or a Desktop save, never silently
overwrites a newer edit. A write without a base is checked against nothing: the latest such
write wins, and the audit records the one it replaced.

**D5. The description is context, not instruction.** The Project chat reads it with its
turns, and every Run started in the Project gets it in its pinned Task briefing, dated and
attributed, so an agent knows how fresh it is and whose words it is. A Run on a Machine that
does not keep the Project gets a pointer to the read (`collie_project` on the Machine that
keeps it) instead of the text. Like **Standing direction**, it has the standing of the
human's earlier words and no more: it is never **Authority**, a **Go** or a
**Confirmation**. **Guidance** stays the approved wording for agents, and the **Project
handover** stays the Project Manager's open commitments.

**D6. A prefill is offered with its source named, and saved only when the human saves.**
The sources are the linked Linear project's overview and a README. Reading one writes
nothing; the human sees the text in the editor, with where it came from, and a save records
that source beside the text.

## Invariant 1

AGENTS.md's first invariant allows a refusal that binds an agent and not a human only for a
harm only an agent could cause. D2 and D3 name it. Every later Run in the Project, and the
Project chat, read the description as the human's own context. An agent's direct write would
put words it read in a repository, a tracker or a tool's output in front of all of them as
the human's. A human writing their own words causes no such harm.

This is the harm, and the exception, that
[ADR-draft-a-humans-standing-direction-outlives-the-chat](draft-a-humans-standing-direction-outlives-the-chat.md)
D3 already allows for Standing direction, applied to a text that reaches a Project's Runs
instead of its chats. The agent loses no reach: it proposes the same text, and the human's
yes makes it theirs, as Guidance does.

## Considered and rejected

- **Keeping the description as Guidance.** Guidance is an instruction agents follow; a
  description says what the Project is. Folding them would turn every goal, link and note
  into an instruction.
- **Letting an agent write it and showing the change as a receipt.** A receipt is read after
  the fact, by which time every Run started meanwhile has taken the agent's words as the
  human's.
- **Keeping every revision.** One text the human edits is enough; the audit says who changed
  it, and no reader needs the old text.
- **Saving a prefill when it is read.** It would make a tracker's or a repository's words the
  human's context without their yes.

## Consequences

- A Project's context is written once and reaches every Run in it, and the Project chat.
- An agent that wants to record a decision in the description asks, and the human answers
  where Guidance is answered.
- An edit made against a revision, whether a proposal or a Desktop save, cannot overwrite a
  newer one: it is refused. A CLI or chat write that names no base replaces whatever is
  current.

When this lands, CONTEXT.md's **Project** says it carries a description, and **Project
description** sits beside **Guidance** and **Project handover**.
