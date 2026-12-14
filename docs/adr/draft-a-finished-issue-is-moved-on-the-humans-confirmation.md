# A finished issue is moved on the human's confirmation

**Status: accepted, to be built.** Builds on
[ADR-draft-a-project-names-its-repository](draft-a-project-names-its-repository.md) (a
Project's **Backlog**), [ADR-0050](0050-a-merge-request-is-its-forges.md) (a merge request
is its forge's) and
[ADR-draft-the-host-works-only-when-asked-or-told](draft-the-host-works-only-when-asked-or-told.md).
Its human-only rule rests on the same harm as
[ADR-draft-a-message-on-a-humans-say-is-posted-as-that-human](draft-a-message-on-a-humans-say-is-posted-as-that-human.md).
Keeps [AGENTS.md](../../AGENTS.md) Invariant 1.

## Context

A Task's work ships and its Linear issue stays open. mk has to remember to move each issue in
Linear by hand, so Linear's view of a Project drifts from what is really live. Collie already
knows the facts: which issue a Task took in, whether its merge requests merged, and whether
production carries them. Until now it only read Linear's open issues: nothing read a team's
completed state, and nothing changed an issue's state. Linear's Done should mean live, not
merely merged, and Linear is read by mk's whole team, so Collie should notice and suggest,
never close on its own.

## Decision

**D1. When a Linear issue is finished.** A Task holds the issue's link, taken by
`linear_intake` or `linear_publish`, and all three of these hold:

- the Task has at least one merge request that was not closed unmerged;
- the forge reads each such merge request as in production;
- none of the Task's Runs is still going.

Every merge request counts: a Task with two is finished only when both are live. One closed
unmerged is not the Task's work and is left out.

**D2. A release tag stands in for production, and nothing else does.** Where the forge reads
the repository as having no production environment, a release tag that contains the merge
stands in for it (INVENTORY.md §5 Q6, decided by mk). Where an environment is listed and does
not carry the merge, the issue waits, whatever its tags say. With neither an environment nor
a release tag, the issue is never suggested, and the read says why. A forge that cannot be
read leaves the issue unjudged, with the forge's reason. Collie never guesses.

**D3. Production is read when the Backlog is read.** The evidence is read from the forge when
the Backlog is asked for, through the Desktop, the CLI or an agent's `collie_backlog`, never
on a clock. It reads only the merged merge requests of linked Tasks on this host. Each Linear
row of the Backlog carries its verdict, finished, waiting or not judged, and the one line
that says why.

**D4. The target state is read, never assumed.** An issue moves to its team's workflow state
of type `completed` with the lowest `position`, read from Linear. It is never a state found
by the name "Done". The Backlog lists only open issues, so an issue Linear has already moved
is never suggested. An issue someone moves after the suggestion is made is skipped when the
suggestion is carried out, naming the state it is in now.

**D5. The suggestion is one Proposal that only a human confirms.** It is one Proposal of
`linear_complete` actions, one per finished issue, each naming the issue, its target state
and the state it had. The host makes it when a Backlog read derives a finished set it has not
proposed, until the Project Manager exists to make it from the same evidence. The Proposal
waits for the operator and never expires. Only a human's yes confirms it: the operator, or
chat carrying their words. The human may leave out any of its actions; those issues are left
as they are, and the Proposal's hash still binds the whole of it. A Project has at most one
pending suggestion: a different finished set replaces the old one, declined by the host. A
human's decline is **Not now**: Collie makes no new suggestion until the finished set gains an
issue the declined one did not hold, and the put-off suggestion stays one click away.

**D6. Why it is human-only.** A Linear state change is written with the Machine's Linear key,
as the human, to a tracker their team reads. An agent confirming it would put words in the
human's mouth where their team reads them, the same harm as
[ADR-draft-a-message-on-a-humans-say-is-posted-as-that-human](draft-a-message-on-a-humans-say-is-posted-as-that-human.md).
That is a concrete harm only an agent could cause, so this is not ceremony under Invariant 1.
An agent may read the evidence and the suggestion, and tell the human about it; its
confirmation is refused with a reason naming the human as the route.

**D7. A move can be undone while the issue is still where Collie put it.** Undo moves an issue
back to the state it had before, only while Linear still has it in the state Collie set.
Otherwise Collie leaves it and says which state it is in now, so it never overwrites a newer
change in Linear.

## Left out

- **GitHub and GitLab issues get no "close?" suggestion.** A merged pull request that says
  "Fixes #n" already closes its issue, and the Backlog lists only open issues, so those leave
  on their own. A forge issue has no team state to read, and closing one would be a new forge
  write on two forges. It is a follow-up if mk wants it.
- **Issues whose Task another Machine holds are not judged.** This host cannot read that
  Task's Runs or merge requests, so the read names the Machine that holds the Task instead of
  a verdict. A cross-Machine production read is a follow-up.

## Considered options

- **Suggest on merge.** Rejected: merged is not live, and Done in Linear should mean live.
- **Close automatically once in production.** Rejected: Linear is the team's, and only the
  human says what it says (D6).
- **Treat a repository without an environment as always in production.** Rejected: it would
  close issues for work nothing has released. The release tag is evidence; its absence is not.
- **Re-read production on a clock.** Rejected by
  [ADR-draft-the-host-works-only-when-asked-or-told](draft-the-host-works-only-when-asked-or-told.md):
  the suggestion lives on the Backlog, and the Backlog is read when asked.

## Consequences

- The forge gains a release read, the newest release tag containing a merged commit, asked
  only where the production read finds no environment.
- The Linear module gains a team's completed-state read and an issue state write, and a
  Linear key without write access fails the move with Linear's reason and the fix.
- `linear_complete` joins guidance and escalations as a Proposal that never expires and
  that only a human's word confirms. `confirm` gains leaving out actions, allowed only when
  every action is `linear_complete`, since those are independent.
- Each move and undo is recorded under the Actor who asked.
- The Project Manager reads the same derivation through `collie_backlog`, so it needs no
  new rule to make the same suggestion.
