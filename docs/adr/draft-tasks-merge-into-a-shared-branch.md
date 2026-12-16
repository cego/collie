# Tasks merge into a shared branch

**Status: draft, to be built.** Builds on
[ADR-draft-a-merge-request-is-released-on-a-humans-go](draft-a-merge-request-is-released-on-a-humans-go.md)
(Release, Merge and Stage, and the rule of 2026-10-13),
[ADR-draft-a-tasks-work-is-what-its-runs-worked-on](draft-a-tasks-work-is-what-its-runs-worked-on.md)
(placement),
[ADR-draft-a-task-lands-when-what-it-owes-is-settled](draft-a-task-lands-when-what-it-owes-is-settled.md)
(Landed),
[ADR-draft-a-change-waits-on-another-runs-change-to-merge](draft-a-change-waits-on-another-runs-change-to-merge.md)
(Prerequisite) and [ADR-0019](0019-a-strategy-not-a-field-name.md) (strategies).

## Context

mk wants several Tasks to land together, such as the steps of Checkout v2. Each one merges
into `feature/checkout-v2`, and one merge request later takes the whole branch to the
default branch. Collie's only relations between branches are **Stacked** and
**Prerequisite**. `collie run publish --onto` can open a merge request onto another branch,
but no Workflow passes it.

Everything else a Run does assumes the default branch. Its branch is cut from it,
Integration merges it in, its review is diffed against the merge-base with it, and
nothing-to-land and a Change's own tests are judged against it. A Run pointed at a shared
branch today would pull the default branch into a merge request meant for the shared branch,
and would be reviewed against the wrong base, without saying so. Release and Stage would
tag, deploy or stage a merge request that only merges into a shared branch.

## Decision

**D1. A Project may name shared branches.** A shared branch is a long-lived branch in the
Project's repository. It targets that repository's default branch and reaches it through
one **final merge request**. Creating one pushes the default branch's head to the new
branch, or adopts a branch that origin already has. Any actor may create one: it publishes
nothing to the default branch or to production. It is recorded under the Actor who made it.

**D2. A Run has one target branch, and one resolver answers it.** A Run's **target branch**
is its `onto`; else the target of a merge request it was given or carries, as the forge
reads it, followed down a stack: where that target is a blocker's branch (D7), the blocker's
own target branch; else the default branch. Everything a Run did
against the default branch asks the resolver instead:

- Integration;
- the review's base (for a Stacked Change, together with its blocker's branch, D7);
- nothing-to-land;
- a Change's own tests and drift, and the Baseline its failing tests are run against;
- recovery and the park re-check;
- a Prerequisite's wait;
- for a Change that is not Stacked, the branch cut at placement and publish's `onto`.

A Run with no `onto` gets the default branch, Stacked or not, unless a merge request in
its stack targets another branch, so it behaves as before. A miss here would judge a Run against the default branch without saying
so, so the resolver is the only place that answers it.

- Rejected: the forge's target alone, not followed down a stack. A Stacked Change with no
  `onto` would then integrate its blocker's branch instead of the default branch, so every
  stack without `onto` would behave differently from today.
- Rejected: passing `onto` to each caller. Each new caller would be one more place to
  forget it.

**D3. `onto` is inherited.** It is a Run input of `plan` and `implement` with an inferred
strategy (ADR-0019). A plan → implement chain, a follow-up, a recovery and a queued Task's
first Run all carry their Task's or parent's target. `create_task` and `start` take it. A
branch that origin does not have is refused at admission.

**D4. Keeping a shared branch current is Integration of the default branch into it.** A
Run of the shipped `shared-branch` Workflow does it. It makes a merge commit, never a
rebase. A conflict goes to its builder. The Run's Checks must pass. Then it pushes without
force. A push the forge refuses parks the Run with the forge's reason. Its `final` Run
then opens the final merge request, whether or not the branch is ready. These Runs are all
placed on the shared branch, so the placement rule makes them one Task: the shared branch's
Task. That Task owes the shared branch until its final merge request merges.

**D5. Release and Stage are offered only on the final merge request.** They are not
offered on a merge request of a shared branch's work: one that targets a shared branch, or
one carried by a Run whose target branch is a shared branch. The second case covers a Stacked
Change inside a shared branch's work, whose merge request targets its blocker's branch (D7).
The `release` and `stage` Workflows refuse such a merge request at their start, before
claiming or staging anything, to humans and agents alike, with a reason that names the final
merge request. Merge stays offered on it and still needs mk's Go.

The harm this prevents: publishing part of a shared branch's work to production or stage.
Because it binds every actor and names a concrete harm, it is a safeguard and not ceremony
(Invariant 1).

This amends the rule of 2026-10-13 only by saying where Release and Stage are offered. It
adds no merge authority to anyone. Who may Go is unchanged.

**D6. A merge request merged into a shared branch settles its Task like any merged one.**
mk decided this on 2026-12-09 (INVENTORY §5 Q1). The Task is Landed and Done, and its status
reads "Merged into `<branch>`". This replaces BRIEF Addendum 16 point 2, which kept such a
Task in Review & test. Landed needs no new derivation: the forge reading the merge request
merged already settles it.

- Rejected: keeping a merged-in Task in Review & test until the final merge request merges.
  A long-lived branch would keep every one of its Tasks on the board for weeks.

**D7. A stack follows its merged blocker.** A Stacked Change starts on its blocker's
branch and targets that branch. When the forge confirms a merge, whoever merged it,
the host moves each open request a Task owes that still targets the source branch to
the merged request's target. The source must belong to that same forge repository.
A fork's branch cannot be a blocker there. Collie leaves Shared branches alone on
either side of the move. The host and release sets serialize the read, write and
read-back so a prior retarget stands and an uncertain response can be reconciled.
The host records the move and the blocker on the owning Run.

Its target branch is not its blocker's branch: following its merge request down the stack
(D2), it is the branch the stack lands on, the same as its inherited `onto`. So, as today
with the default branch, a Stacked Change integrates the branch its stack lands on. Its
review keeps today's base: one that holds both its blocker's branch and the target branch it
integrated, so neither the blocker's commits nor the target's are reviewed as this Change.
Where those two cannot be merged cleanly, the review falls back to the merge-base with the
blocker alone, as today, and the target branch's changes may then show in it.

In a stack C → B → A whose plan has `onto: feature/checkout-v2`: A's merge request targets
`feature/checkout-v2`, B's targets A's branch and C's targets B's branch, until the forge
retargets them as their blockers merge. Every Change integrates `feature/checkout-v2`, and
C is reviewed against a base holding B's branch and `feature/checkout-v2`. A shared branch
is not a blocker.

**D8. Seam for slice 14.** A Project Manager's merge into a shared branch goes through the
same Merge path, under a grant. This ADR does not grant it.

**Out of scope:** a draft final merge request; renaming or deleting a shared branch; a
shared branch that targets anything but the default branch.

## Consequences

- A Task started with `onto` builds on its siblings' merged work, opens its merge request
  onto the shared branch, and is reviewed only on its own change.
- The UI says "shared branch", never "integration branch": that name would clash with
  **Integration**.
- A Task merged into a shared branch moves to Done (the board's Finished section) and is
  archived by the same Landed and archive rules as any merged Task, although its work has not
  reached the default branch. Its card and status read "Merged into `<branch>`" there. The
  shared branch's Task stays on the board until the final merge request merges.
- Merging to the default branch, the final merge request included, stays mk's.
