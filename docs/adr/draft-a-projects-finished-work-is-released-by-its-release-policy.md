# A Project's finished work is released by its Release policy

Status: accepted and built. Amends
[the Release Go ADR](draft-a-merge-request-is-released-on-a-humans-go.md)
and [the Manager grants ADR](draft-a-project-managers-authority-is-granted-per-project.md).

## Context

The operator's PM thread finds finished Tasks whose merge requests still need Release.
Some Projects want the operator to give each Go. The operator chose automatic Release
for Collie and Collie Desktop redesign, with manual as the default for other Projects.

## Decision

- Each Project has a **Release policy** (`release: manual | automatic`). `manual` is the
  default, including absent fields and work with no Project. Setting `automatic` through
  `manager_set`, `collie project manager <project> --set release=automatic` or chat
  requires a human, or chat carrying the human's words; setting `manual` is open to
  anyone.
- In `manual` mode, the host starts no Release Run; a finished green merge request gives
  its Task one ready Release action under Needs you, and the operator's Release supplies
  the Go for the head it names.
- In `automatic` mode, the host owns a durable per-merge-request claim
  (`collie_release_claims`) and reconciles it with existing Release Runs, including a
  manual Release racing the scan. It groups a Task's eligible finished open merge requests
  (not drafts, not set to merge themselves, not targeting a Shared branch, no active Run
  owning the branch, no external blocker outside the set, and never previously carried by
  a Release Run on this host) into one Release Run in `stackOrder` with tag-once
  behaviour. Pending claims recover across restarts, and an unsuccessful terminal attempt
  stays visible on the board with a human recovery action and no background restart loop.
- At each Go of a Release Run it started under the policy, the host gives the Go itself
  while the Project's policy is still `automatic`, the Go's `shipping` action is `merge`,
  the actual target agrees with the proved target and is outside any Shared branch, and
  fresh forge details and review standing confirm the head, approvals, answered review
  and mergeability. Switching to `manual` restores the human Go, including for a started
  Release Run. Stage, deploy and explicit human exceptions (including a missing Helle
  claim) always wait for the human.
- In an `automatic` Project, `implement` ends at its merge request when no `then` was
  given, as `then=finish` does, so Collie's Release policy takes it from there.
- The Project's Manager log records the host's automatic starts and Gos with host
  attribution (`by: "host"`), the policy, merge requests, stack order, `why`, `evidence`
  and deterministic receipt identity so replay cannot duplicate rows. The Manager's own
  authority still comes from its grants and never includes answering a Release Go.

## Consequences

The operator chooses once per Project whether a finished, proved merge needs their Go.
Changing that choice affects the work Collie may still take up or merge. Each automatic
Go is attributable to the host applying the Project's policy.
