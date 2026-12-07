# A review comment goes where the human sends it, and a Task's comments go together

**Status: accepted, built in Desktop.** Amends
[ADR-0051](0051-a-review-comment-is-written-on-desktops-own-views.md) D1 (drafts held per
Run) and D6 (no comment reaches the forge).

ADR-0051 sent every review comment privately to one agent of the Run it was written on. Two
needs it did not meet came from reviewing a merge request in Desktop. Some comments belong
with the merge request's reviewers, on the forge, where they can answer them. Some belong
with everyone who works on the Task. And a Task's work is spread over several Runs: a
source Run's plan is read from Task Evidence, while the change is read on another Run. The
human's comments on both were held by different Runs, so they could not go as one message.

## Decision

**D1. The comment box names where the words go before they are sent.** It offers three
destinations. **Private draft** is always offered and is the default. **Thread** is
offered on a merge request's diff, once its threads were read and the forge login may
start one. **Task post** is offered where the record has a Task. The box says where the
words go and who reads them, and so does the send button's accessible description.

**D2. A thread is posted as the Machine's forge login, under an operation key.** Desktop
makes the key when the comment is sent and keeps it with the words until the forge has
them. Every retry sends the same key, so the host can tell a lost answer from a thread
never written. An answer that is lost leaves the words and the key, saying the thread may
have landed, and nothing is posted again blindly. A thread goes only on lines the change's
patch has; on other lines the box says why and keeps the words.

**D3. Reply, Resolve and Reopen are offered only as far as the login may.** A thread the
login may only read shows no control. A reply is kept under its own key, as a new thread
is. Resolve and Reopen say their result once, then read the threads again unless the forge
refused.

**D4. A Task post goes to the Task's Activity and carries only its own words.** It names
the lines it is about and quotes them. Private drafts never go with it, and no forge
thread is written.

**D5. A Task's private drafts are sent together from any of its Runs.** A record of a Task
shows and sends its own drafts with the drafts its Task's other Runs keep that say where
they are without their Run:

- A plan draft is named with its Run, as "`file` in the plan of Run {run}".
- A draft on a merge request's lines names the merge request and head already.

A draft on a Run's own branch patch stays with that Run, because its `path:line` means
nothing on another Run. The drafts go as one Delivery to the agent chosen on the open Run,
and the list names that agent and Run before sending. The revise instruction is added only
for the recipient's own plan, because another Run's ticket is context, not the recipient's
to rewrite. Drafts are cleared from every Run that kept them only when the host has taken
the Delivery. A failed Delivery, to an agent that has ended for example, keeps them all, so
the human can pick another recipient.

## Considered

- **Keeping drafts by Task instead of by Run.** Every lookup, edit and clear would change,
  and branch-patch drafts would still need a Run. Desktop keeps drafts by Run and gathers a
  Task's when it shows or sends them.
- **Naming a plan draft's Run when it is written.** The recipient is not known then. The
  Run is named when the draft is gathered for another Run's record.
- **Posting a thread without a key.** A lost answer would leave a choice between posting
  twice and never posting.

## Consequences

- Drafts and operation keys are still held only while Desktop runs (ADR-0051). A thread
  whose answer was lost when Desktop quit is not sent again.
- Private drafts and Task posts never change the forge's thread count.
- Desktop's native board and `desktop/src/shared/review-comments.ts` compose the same
  message, plan Run included.
