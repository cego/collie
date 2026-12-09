# Review comments go to the builder, or start a follow-up

**Status: accepted, to be built.** Amends
[ADR-0051](0051-a-review-comment-is-written-on-desktops-own-views.md) D2 (the recipient) and
builds on [ADR-draft-a-review-comment-goes-where-the-human-sends-it](draft-a-review-comment-goes-where-the-human-sends-it.md) D5.

ADR-0051 sends a Run's drafts to its newest live agent, or to the agent the human picks. In
Desktop that preselects the planner on a plan Run and "the agent at work" on any other
(`delivery_choices`). Reviewing a built change, the human wants the builder, who wrote it.
When the Run has finished and no agent is live, the drafts have nowhere to go: the send
fails, and the human must start a follow-up by hand and copy the comments into it. A draft
can only comment, so "use this wording instead" and "drop this" are written as prose the
agent has to reconstruct. A Task with two merge requests shows a draft's file and lines
without saying which merge request's diff they are on. After plan comments are sent, the
Plan view re-reads changed files (ADR-0051 D4) but cannot say what changed since the human
sent them, so checking that the comments landed means reading the whole plan again.

## Decision

**D1. A diff draft goes to the Run's live builder by default.** The recipient list puts
the builder first when one is live. With no live agent on a finished Run whose host offers
its Follow-up, the default is **a follow-up Run**. A declared Follow-up the host does not
offer, such as one on a Run whose work is disposed of
([ADR-0025](0025-a-card-is-facts-and-an-offer-is-a-declaration.md)), does not count.
Otherwise the list is today's. A plan draft
still goes to the planner first. The human can pick any listed recipient, as before.

**D2. Sending to a follow-up Run is Send back.** It opens one form with a note Desktop
drafts from what it already holds: each Check that is not proved at the pushed head, each
draft, and the acceptance criteria nobody has ticked. The human edits or keeps the note
and sends it. Desktop starts the Run's Follow-up with the note and the composed drafts as
its text, through the same `followUp` operation the CLI's `collie run follow-up` and
chat use, so an agent can do the same (Invariant 1). The drafts are cleared only when the
host has started the Run, as a Delivery's are.

**D3. A draft comments, suggests a replacement, or marks the quoted text for deletion.**
All three compose into the same text, word for word, whether it goes to a live agent as one
Delivery or to a Send back's `followUp`: a replacement says "Replace it with:"
followed by the new text, and a deletion says "Delete this.", each followed by the human's
reason when they gave one. They apply to the plan and the diff alike. Desktop composes that
text in two places, the board's Rust `compose` and
`desktop/src/shared/review-comments.ts`; they change together and give the same text for
the same drafts, held to one shared fixture of drafts and the text each composes. Desktop never applies
them itself: only the Run's agents change the plan (ADR-0051 D4) or the code.

**D4. A diff draft names its merge request when the Task has more than one.** The draft, the
tray and the composed anchor line say "on !609". Only a draft whose anchor is on a merge
request's diff is labelled: a draft on the Run's own patch names no merge request, and with
one merge request on the Task, none of them adds it.

**D5. Sending plan drafts records the plan as it was.** The `deliver` that carries plan
drafts says so. When the host has taken it, it records on the plan's Run the Artefact
revision of every file in the plan directory, with who sent it and when
(ADR-draft-a-run-retains-its-material-by-revision keeps those revisions). The Run's plan
panel then serves, for the latest such send, which files are new, revised or removed since,
and each revised file's added and removed lines, compared the way a Task spec's revisions
are. A `deliver` without the mark records nothing.

## Considered

- **Desktop keeping the plan text it sent.** It is lost when Desktop quits, and an agent
  asked "did the planner take my comments?" could not see it.
- **Recording only a digest.** It says whether the plan changed, not what changed.
- **Sending to a follow-up without a form.** The note is the human's words to the next
  Run; drafting it saves typing, but the human sees it before it goes.

## Consequences

- A review sent to a finished Run whose host offers a Follow-up starts work instead of
  failing.
- Older hosts ignore the plan-send mark, so their Plan view shows no comparison.
- A plan-send record is a Run's own record and goes with the Run.
- Slice 9's Task chat can be added to the recipient list as another choice; nothing here
  fixes the list's length.
