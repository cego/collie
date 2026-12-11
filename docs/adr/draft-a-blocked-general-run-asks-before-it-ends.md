# A blocked general Run asks before it ends

**Status: draft.** Amends [ADR-0056](0056-ad-hoc-work-is-a-general-run-in-place.md) D1,
which said a `blocked` reason fails the Run.

## Decision

A `general` generalist that cannot finish reports one of two things. `blocked` is a
decision, approval or action only a person can give. `failed` is work that went wrong.

**D1. `blocked` asks.** The Run opens a Choice, `blocked` and then `blocked-<n>`. Its
prompt is the blocker, and it offers two options: Resume, recommended, and Finish. The
person's decision in words reaches the generalist through the Steering entry or any
message to it. That message supersedes the Choice until the agent's work on it ends.

**D2. Resume sends the same generalist back.** It is told its earlier blocker, and that
what the person said in its session since is their decision. Then it writes its Output
again.

**D3. Finish ends the Run complete.** Its result is the summary, with the blocker named as
left undone.

**D4. `failed` fails.** The Run ends `failed` with that reason. Where both are set,
`failed` wins.

## Consequences

A blocked `general` Run is a Decision in Needs you, not a failure. A Schedule's next
occurrence waits for it, as it waits for any Run still asking. A Run nobody answers stays
asking until someone answers, holds or stops it.
