# The board is the loop

**Status: accepted, to be built.** Decided for the Collie Desktop redesign, slice 5 (run-a26489ff),
from the redesign's draft A10. Amends [ADR-0013](0013-the-board-is-cards-of-tasks.md) and
[ADR-draft-ready-to-ship-is-a-section-of-its-own](draft-ready-to-ship-is-a-section-of-its-own.md) D1
for what Desktop draws. Builds on [ADR-0038](0038-the-host-builds-and-serves-the-board.md) (the host
builds the board), [ADR-0025](0025-a-card-is-facts-and-an-offer-is-a-declaration.md) and
[ADR-0029](0029-one-host-acts-for-a-run-and-a-workflows-name-decides-nothing.md) (a workflow's name
decides nothing).

## Context

Desktop's board stacks the host's sections: Needs you, Ready to ship, Waiting on you, Working,
Queued and Finished. They answer "what does Collie want from me", but not "where is this work".
A Task moves between sections whenever its attention changes, so it never has a place of its own,
and a human who plans, has Collie build, then reviews and tests reads the loop off no screen.

The section rule also exists twice: `sectionOf` in the host's board model, and a copy in Desktop's
Rust board model that sorts, folds and counts with it. The two can drift, and a change of meaning
has to be made in both.

## Decision

**D1. Desktop's board is four columns, one per phase of the loop: Planning, Building,
Review & test, Done.** A Task is in exactly one phase. The column is where it is, not what it
wants.

**D2. The host derives a Task's phase once, beside `sectionOf`, from facts it already has:**

- **Done**: the Task is Finished.
- **Planning**: nothing has been built yet (the Task carries no branch and no merge request), and
  it is queued, its plan is ready, or its leading Run's recorded Outcome is `plan`. The Outcome is
  what the Workflow declares, so no workflow name is read.
- **Review & test**: the Task carries a merge request or a branch and nothing is working on it:
  Ready to ship, Waiting on you, or Needs you.
- **Building**: everything else: a Task something is working on, and a Task that needs you or
  waits with nothing built outside planning.

Against the host's sections, where "plan" means its plan is ready or its leading Run's Outcome
is `plan`:

| Section        | No branch, no merge request     | A branch or merge request |
| -------------- | ------------------------------- | ------------------------- |
| Needs you      | Planning if plan, else Building | Review & test             |
| Ready to ship  | Planning if plan, else Building | Review & test             |
| Waiting on you | Planning if plan, else Building | Review & test             |
| Working        | Planning if plan, else Building | Building                  |
| Queued         | Planning                        | Building                  |
| Finished       | Done                            | Done                      |

**D3. Needs you is an attention mark, not a place.** The host serves it with the phase, from the
same rule that puts a Task in the Needs you section today. Desktop draws it as a badge on the card,
a count on the column header and a filter that dims the rest. A Task that needs you stays in its
phase.

**D4. Both travel as optional fields of `TaskView` at protocol 5.** An older Desktop ignores them.
A Desktop reading a host that serves neither (a development checkout, or the moment before an
upgrade) draws the Task in Building with no badge; its question still shows on its card.

**D5. Desktop keeps no copy of the section rule.** The Rust `Section`, `section_of`, and the
sorting, folding, counting and header sentence built on them are removed. Within a column Desktop
puts the Tasks that need you first, then the newest. The host's sections stay the meaning of
`collie board`, `collie --json board` and chat, which read `sectionOf` as before.

## Consequences

- A Task whose Run is working is in Building even when it has a merge request, so a Release Run
  merging after its Go shows in Building until it lands. This was accepted: Working means a Run is
  doing the work.
- A Task with a branch and a question sits in Review & test with the Needs you badge, not in a
  section above everything else. The badge, the column count and the filter are how it is found.
- A failed Run with nothing built is in Building with the badge, which says the build stopped.
- The Ready to ship and Waiting on you words remain the card's state and the host's sections; they
  are no longer places on Desktop's board.
