# A Done Task is archived by hand or by its age

**Status: draft.** For the Collie Desktop redesign, slice 3 (the Archived page). **Amends:**
[ADR-draft-the-host-works-only-when-asked-or-told](draft-the-host-works-only-when-asked-or-told.md)
D2 (a Task is archived 24 hours after it is Finished) and the CONTEXT **Archived** entry.

## Context

A Finished Task leaves the board 24 hours after its Runs last worked. The day is a constant in
the board's derivation, so nobody can keep finished work in view longer or clear it sooner.
Nothing archives a Task by hand, and nothing brings one back but a steer, a resume, a Follow-up,
a new Run on its branch or merge request, or its merge request read reopened.

**Finished earlier** lists archived Tasks with their Project, workflow, Run count and date. It
cannot say how a Task ended, and it cannot be searched. Desktop's redesign gives archived Tasks
and Projects a page of their own (BRIEF Addenda 17 and 19). It needs both facts, and a way to
archive and restore a Task by hand. Projects can already be archived and restored.

## Decision

- **D1. `board.done_days` replaces the fixed day.** A shared setting (ADR-0043), in whole days,
  at least 1, default 1, so nothing changes until someone sets it. The derivation reads it when
  it judges a card. A change moves every Live Finished card, so each one is judged again against
  the new value without waiting for another fact to move. Raising it brings back no Task that
  is already archived: being archived is recorded once (D2 of the amended ADR).
- **D2. `task_archive` archives a Finished Task by hand.** It takes a Task that is Live, has
  Landed and has no Run still going, asking or stalled: what the board draws under Finished.
  Anything else is refused, and the refusal says what the Task still owes or is still doing.
  An Unseen Task can be archived by hand, since the person archiving it is looking at it. It is
  recorded the way the age rule records it: `archived_at` once, its card row deleted, and never
  derived again. Archiving a Task that is already archived changes nothing and succeeds.
- **D3. `task_restore` makes an archived Task Live again.** It is a revival like a steer's: the
  Task is derived again from its facts and, if it is still Finished, stays in Finished for
  `board.done_days` from the restore. Restoring a Live Task changes nothing and succeeds. The
  undo of an archive is a restore, and the undo of a restore is an archive.
- **D4. The host records a Task's Ending when it archives it.** It records it from the Task's last
  card, by whichever rule archived it, beside `archived_at`. The record holds the Ending, the
  leading merge request's short reference and whether the age rule or a hand archived it. The
  Ending is the first of these that holds:
  - `released`: a merge request the Task carries is read in production;
  - `merged`: one is merged or on stage, or a Run records `merged`;
  - `superseded`: what it owed is settled by `superseded`;
  - `abandoned`: what it owed is settled by `abandoned`;
  - `stopped`: its leading Run was stopped with nothing to land;
  - `finished`: anything else, such as a review, an investigation or a plan with a Disposition.

  A Task archived before this decision has no Ending recorded and is shown as not recorded.
  Nothing is backfilled (ADR-0027). A shared branch's "merged in" is added with shared branches,
  not here.

- **D5. `finishedTasks` carries the Ending and takes a search.** Each Task also carries its
  merge request and how it was archived. The read takes a text that matches a Task's label, its
  merge request or its Ending's word, case-insensitively. It keeps the Project filter it already
  has and its keyset paging on `(archived_at, task)`. It stays a read of History on request,
  so no host cost grows with History (D4 and D15 of the amended ADR).
- **D6. A Run's agent cannot archive a Task or a Project.** Every other front door can,
  including a chat acting on the human's word, and anyone can restore. Invariant 1 check: the
  harm is one only an agent can cause. A Run's agent acts on what it reads in repositories and
  trackers. Archiving takes finished work, or a whole Project, out of the human's sight. So an
  instruction planted in what it read could hide work the human never saw, and the human would
  not know to restore it. This is the same reason a Run's agent cannot set
  `standing_direction`. The Project Manager agent of the redesign is bound by its Manager
  grants, not by this rule.

## Consequences

- How long finished work stays in view is a setting, and the archive is a place a human can
  put work away and take it back from.
- Archived Tasks from before this change show no Ending. The list says so rather than guess.
- Desktop draws the Archived page from `finishedTasks` and the Projects it already reads.
  Older Desktops ignore the new fields.
