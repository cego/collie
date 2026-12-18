# A Project Manager's authority is granted per Project

**Status: accepted, to be built.** The design's A7; its shared-branch exception was added
on 2026-12-14 as the sixth kind, `merge_shared`.
It amends D4 of
[ADR-draft-a-project-manager-is-a-long-lived-agent-of-its-project](draft-a-project-manager-is-a-long-lived-agent-of-its-project.md),
fills the seam its D10 left for the Manager's own record and limits, and settles the
"Escalation as News" question D5 of
[ADR-draft-news-wakes-the-project-that-owns-it](draft-news-wakes-the-project-that-owns-it.md)
left open. It keeps the human's Go of
[ADR-draft-a-merge-request-is-released-on-a-humans-go](draft-a-merge-request-is-released-on-a-humans-go.md),
and makes it hold against a Manager's answer. The host can give the merge Go under
[the Project's Release policy](draft-a-projects-finished-work-is-released-by-its-release-policy.md).
It amends D1 of
[ADR-draft-an-open-merge-request-is-staged-by-a-run-of-its-own](draft-an-open-merge-request-is-staged-by-a-run-of-its-own.md),
whose start is its own request with no Go, for a Manager alone.

A Project's Manager acts as an agent carrying its Project
([ADR-0039](0039-every-operation-records-who-asked.md)), and the only limit on it is
scope: `outsideAuthority` in `src/run-actions.ts` refuses an act on a Task outside its
Project, and only where `carryOutAsked` carries an act out at once. The operator cannot
say, per Project, "answer Run questions on your own, but ask me before you start new
work". Nothing records why the Manager did what it did, or on what evidence, and nothing
takes one of its acts back. The audit names who asked, per Run, with no reasoning and no
undo. When the Manager needs the operator, its only tool is an Escalation, defined for
destructive choices and answered yes or no, so it cannot offer "release it, hold it or
send it back" with its recommendation already chosen. A rotated Manager starts from its
handover alone, without what it already decided.

## Decision

**D1. The human grants a Manager six kinds of act per Project.** Each **Manager grant**
is `own` ("On its own") or `ask` ("Ask me"), kept on the Project record beside its
Manager override, and every kind defaults to `own`, so a new Project's Manager manages
without setup:

| Kind           | Label                        | The acts it covers                                                                         |
| -------------- | ---------------------------- | ------------------------------------------------------------------------------------------ |
| `start`        | Start work                   | `start`, `create_task`, `take_offer`, `linear_intake`, `task_edit_spec`, `task_adopt_plan` |
| `follow_up`    | Follow up                    | `followup`, `deliver`                                                                      |
| `heal`         | Heal stuck Runs              | `resume`, `hold`, `release` (lifting a hold), `stop`                                       |
| `answer`       | Answer Run questions         | `answer`                                                                                   |
| `past_usage`   | Keep going past usage limits | the fallback judgement before a wake (D5)                                                  |
| `merge_shared` | Merge into a shared branch   | the **Go** of a merge into a shared branch of its Project (D12)                            |

An absent kind takes its default. A kind this host does not know is kept and ignored, so
a later kind is one more row. Acts within the Manager's Project-coordination allowlist
outside the table remain ungated unless listed above; acts outside that allowlist are
refused by default (D3). "Resolve review conflicts" is not a kind:
a dispute reaches the Manager as a Run's question or a post, and `answer` and
`follow_up` cover both.

**D2. Some acts are always the human's, and no grant opens them.** They are listed with
the grants as locked, and setting one is refused:

- **Merge into the default branch and Release: answering a Go, or picking an option that
  starts one.** The harm, for Invariant 1: a Go merges into the default branch, tags and
  plays production, which nobody can take back, and the operator's 2026-10-13 rule is that
  this happens only on a human's Go. Today that rule holds only for a Go inherited from a
  human's Release (`releasedByHuman` in `workflows/release.workflow.ts`). A Go asked on the
  Run is taken from whoever answers it: the engine's `answer` records the answerer and
  requires no human. Every such question already carries a `shipping` mark (`ShippingGo`
  in `src/shipping.ts`: `merge`, `stage` or `deploy`). An option can now carry the same
  mark's action, declared by its Workflow where picking it commits to shipping: implement's
  "What next?" marks `Release` with `merge` and `Stage` with `stage`, since either
  starts its child Run the moment it is picked. The admission of D3 refuses a Manager's
  `answer` to a marked question, or one that picks a marked option, whatever its `answer`
  grant says, and tells it to escalate with that option as its recommendation. So the
  human's pick of an escalated `Release` is the answer that starts the Release Run, and the
  Release Run inherits it as their first Go (`releasedByHuman`). `Finish` and an ordinary
  Choice carry no mark and stay under `answer`.
- **An answer recorded as the human's say.** Some unmarked options act or record in the
  operator's name. Release's `Release without a Helle claim` (`workflows/staging.ts`,
  worded by `workflows/release.workflow.ts`) merges and tags with no claim and is recorded
  as "released without a Helle claim on the human's say", which Release ADR D6 leaves to
  the human. `Post for approval` posts the merge request in the team's channel as the
  operator
  ([ADR-draft-a-release-shares-its-merge-request-on-a-humans-say](draft-a-release-shares-its-merge-request-on-a-humans-say.md)
  D2), and `I shared it` records that the operator shared it. The harm, for Invariant 1:
  a Manager's pick of one would put the operator's name on a waiver, a post or a claim they
  never made. So an option, or a whole question, can declare itself the human's say, and
  Release declares these three. The admission of D3 refuses a Manager's `answer` that picks
  one, whatever its `answer` grant says, and tells it to escalate. Release's other options,
  `Wait for changes` and `Try again` among them, act in nobody's name and stay under
  `answer`.
- **Starting a Release.** No Release start that can tag, stage or deploy is a Manager's. A
  Workflow whose start can ship without a further Go declares so in its definition, Release
  and Stage among them, and the admission of D3 refuses a Manager's `start` or `take_offer`
  of one, whatever its `start` grant says, and tells it to escalate with the start as its
  recommendation. A **Merge** is not one: a Release start given `ship: merge` alone, as
  implement's Merge offer declares (`ships: "merge"`), stays under `start`. It merges only on
  a Go, the human's unless `merge_shared` gives it (D12), and its recovery of a merge request
  already merged finishes no tag or stage (`mergeOnly` in `workflows/release.workflow.ts`),
  so the harm below cannot follow from it. The
  human's two ways to start a Release differ, and both stay theirs:
  - **A human's direct start** (`collie run start release`, `start`) is a fresh Release
    with no parent and no recorded offer, so `releasedByHuman` is false
    (`workflows/release.workflow.ts:590-616`, `:844-859`) and the Run asks its marked Go
    on the Run before it merges (`:1690-1705`).
  - **A human taking the Release offer, or picking `Release` at "What next?"**, is the
    first Go and only that: the host records an offer's start only for a human, and a
    parent's `Release` answered by a human counts (`releasedByHuman`, `:590-616`), so the
    Run reads the first Go as given (`given-go`, `:844-859`) and takes its first option
    without asking (`go-n.given`, `:1690-1705`; Release ADR D8; this ADR's D8), as long as
    the head it read at its start has not moved and no approval was withdrawn (`holdsFor`);
    otherwise the marked first Go is asked. What that first Go does depends on the merge
    request (`:939-945`). For a package it is `Release`, so the Run merges and tags at once.
    For an application with merge-request test or stage jobs it stages the head unmerged,
    and the production Go is still asked (`:1829-1847`): send it, leave it for whoever plays
    production, or `Finish`, which merges nothing. So an escalated `Release` is the human's
    pick: its actions run as the human, so the pick is the start and the first Go together,
    and any later Go stays the human's to answer (above).

  The harm, for Invariant 1, is recovery. A Release Run started on a merge request that is
  already merged takes over the landing of a Run that landed it and ended without
  succeeding, and then claims, tags and stages without a new first Go (Release ADR D9;
  `take-over`, `:883-894`, `:1002-1017`). That Go was given for the earlier Run. Whether
  to finish its release now is a fresh decision to put a tag on production, and a Manager
  starting the Run would make it for the human. The host cannot tell a recovery from a fresh
  Release at the start, before the Run reads its merge request, so no Release start is a
  Manager's; a fresh one it was refused would only have waited for the human's Go anyway.
  Recovery needs a qualifying landing record: `src/landing.ts:282-304` refuses a merge
  request no Run on this host landed, one still being released or already released, and
  one merged at another commit than the recorded landing. A merge recorded as landed under
  Release ADR D8, including one the operator's login merged by hand at the attempted head
  after an interrupted attempt (`src/landing.ts:84-104`), qualifies; a merge without such
  a record cannot be recovered. A tag Run over a set of merges (`together`, `:715`) is not
  ordinary recovery; it is a Release start like any other, refused to a Manager.

- **Stage.** A Stage Run's start is its own request: it asks for no Go. When every Helle
  project it needs is free, it claims them all and puts the merge request's unmerged head on
  stage before its first question; when some are held, it asks first, offering to queue for
  them or to finish, and to stage only what is free only when some of its deploy jobs are
  free (`workflows/stage.workflow.ts:422-429`). The harm, for Invariant 1: a Manager acts
  unattended, on News, with nobody who asked to test. A Stage it starts, or whose queue or
  restaging choice it answers, takes free stage capacity and holds those projects' claims
  with nobody there to test the head or to answer `Done` or `Leave it on stage`, which give
  them back; a tester who comes next finds stage and the claims taken and waits on a Run no
  one watches. A human's start, or an agent's carrying the human's words, has someone who
  asked to test. So Stage declares that its start can ship without a further Go, which
  refuses a Manager's start as Release's is, and declares every question it asks the human's say:
  its claim, adoption and unclaimed choices (`workflows/staging.ts`) and its "Test it
  there" choice of `Done`, `Stage again` or `Leave it on stage`, also for a Stage Run
  started as implement's child.
  Any other actor starts and answers Stage as the Stage ADR's D1 says.

Every one of these is read from a declaration, never from a Workflow's name
([ADR-0029](0029-one-host-acts-for-a-run-and-a-workflows-name-decides-nothing.md)).
The `shipLock` check binds every non-human caller (`!speaksForHuman(actor)`), covering
non-Manager Run agents as well as Project Managers. Only a human (or chat carrying the
human's words) may satisfy locked shipping acts; only a Project Manager whose Project
grants `merge_shared: own` retains the shared-branch merge Go exception (D12).

- **Archive a Project.** Slice 11's D5 refusal, unchanged: archiving ends the Manager, so
  an agent could remove the oversight over its own work.

The rest of slice 11's D4 also stands on its existing paths: a Project description edit
and an agent-written plan's hand-over are Proposals that wait for a human's yes, and
removing a Project artefact follows that artefact's rule. The locked list is data the
admission of D3 reads, so if the operator later grants a Manager a per-Project Release, it
is one more kind with its default `ask` and its own Invariant 1 check, not a rework.

**D3. One Manager admission judges every act a Manager carries out (Invariant 2).**
`outsideAuthority` grows into one admission (`managerAdmission`), paired with a
default-deny Host RPC binding (`managerBound`). Both are **default-deny allowlists**: acts
within the Manager's Project-coordination allowlist remain ungated unless listed in D1's
grant table, while host-wide, schedule (`schedule_*`), verification-command
(`set_verification`), defaults/definition (`update_defaults`, `fork_definition`),
host-admin (`upgrade`, `onboard`, `cleanup`, `home_cleanup`), Project-creation
(`project_create`, `project_suggestion_dismiss`), Linear-rollback (`linear_move_back`), and
direct mutating Host RPCs outside the read, `DOOR_ACTS`, and action-carrying allowlists
are refused. Without default-deny allowlists, a non-human caller could plant host-executed
commands or bypass Project grants and audit logging when new actions or RPCs are added.
`managerAdmission` applies to an act whose Actor carries a `project` and does not speak
for the human (`speaksForHuman`). It first refuses unallowlisted action kinds and acts
outside the Project, failing closed when a Run, Task, Project, or installation does not
match the Manager's Project. It then refuses a locked act (D2), and an act whose kind is
set to `ask`, naming the grant or the lock and telling the Manager to raise an Escalation
with the act as an option (D8).

Today `outsideAuthority` is called in one place only: `carryOutAsked`, which carries
out a `collie_do` or `act` at once. The host's other front-door RPCs in `src/host.ts`
reach a Run without it: `start`, `answer`, `control` (hold, stop and lifting a hold),
`resume` (through `auditedControl`, which the CLI's `collie run resume` takes),
`steer`, `steerAbout` (which `collie steer` takes), `invoke` (an offer) and `followUp`,
and `carryOut`, which carries out a recorded Proposal. The admission is called from each
of them, with the act each one stands for, so a `collie` command in the Manager's pane is
judged as its Collie tool is. A route that records a Proposal and then carries it out
passes the whole Actor it was given, Project included, down to `carryOut`. Today
`steerAbout`'s steer hands `carryOutProposal` only an origin and a request id
(`src/operations.ts`), so a `deliver` a Manager steers would reach the admission with no
Project and skip `follow_up: ask`; it must carry the asker's Actor instead. `confirm`
also calls `carryOut`, with the confirmer's Actor, which is the human's for an Escalation
(D8).
A new RPC that acts on a Run calls it too. A Manager's calls reach its own Project's host,
which judges them against that Project's record. The same Actor is bound whether it is the
host's Manager or a Desktop Project chat standing in for one without the human's words.
A human, or chat carrying the human's words, is never bound by a grant: the grants limit
the Manager, not the operator.

**D4. Narrowing a grant is anyone's; widening one is the human's.** `manager_set` takes
`grants`. Setting a kind to `ask` is open to every actor (Invariant 1). Setting one to
`own` needs a human or chat carrying the human's words. The harm: a Manager that could
widen its own grants would authorise itself, which is why a Run's **Authority** is the
human's and why `update_defaults` refuses to widen it. A change is delivered to the
Manager at once, so it never acts on a grant just withdrawn.

**D5. `past_usage` is judged where the Manager's agent is chosen.** At `own`, slice 11's
D7 chain is judged as built. At `ask`, only the first choice is: with no room, the
Manager is neither woken nor launched on a fallback, its Project view says it is out of
usage until its window resets, and its Project's News goes to the Flock chat as a paused
Manager's does. No Escalation is raised for it. A Run's usage is not touched (Invariant 8).

**D6. The Project's host keeps a Manager log of what its Manager did for the human.** It is
rows of the host's database beside slice 11's Manager journal. An entry is `acted` or
`escalated`, and carries the Task or Run it was about, the Manager's reasoning (`why`)
and evidence (references to Runs, merge requests, posts or check logs), and:

- for `acted`: the act, the grant that allowed it, its receipt (the request, its state and
  note), and its undo where one exists;
- for `escalated`: the question, the options, the recommendation and, once given, the
  answer and who gave it.

Every act the Manager carries out is logged, applied or failed, except its own
record-keeping: `task_post`, `commitment_open`, `commitment_check`,
`commitment_close`, `task_follow` and `task_unfollow`. A `task_decision` is logged,
because it is how the Manager records a choice not to act. A refused act is not: the
Escalation that follows it is the record. `why` and `evidence` are optional on
`collie_do`, `collie_propose` and the CLI, because refusing an act for want of a
reason would be ceremony; the Manager's prompt asks for both, and an entry without them
reads "No reason given". A Manager log entry is not a Task's **Decision** (what a Task waits
on a human for) and is not a `task_decision` post: it is the Manager's account to the
operator, on its Project, of an act already done.

**D7. Undo carries out a stored inverse once, as whoever asks.** The host computes the
inverse when the entry is written, from a fixed table: `start`, `take_offer` and
`followup` are undone by stopping the Run they started; `stop` by `resume`; `hold` and
`release` by each other; `task_file` by filing back; `schedule_add` by
`schedule_remove`; `schedule_pause` and `schedule_resume` by each other; and
`project_star` and `project_unstar` by each other. Everything else, an `answer`, a
`deliver` and a `create_task` among them, has none, and its entry says it cannot be
undone because it already happened. `manager_undo` carries out the inverse as the asking
actor, through D3 and every other ordinary check, so an undo grants nothing its asker
lacks. It is refused for an entry already undone or with no undo. An inverse that fails
leaves the entry as it was and says why. A successful undo is recorded on the entry and
told to the Manager, so it does not redo the act. An undo is not an Escalation's answer:
it reverses an act already done, by anyone's request, where an answer chooses an act not
yet done, and only the human gives one (D8).

**D8. An Escalation carries guided options, and only the human picks one.** Beside its
actions, `escalate` takes a question and two to four options, each with an id, a title, a
one-line detail and the actions it would carry out, exactly one of them the
**Recommended solution**: a **Choice**'s shape. It may name its Manager's own Project in
place of a Task when it is about no single Task. The content hash covers every option's
actions, so the operator approves only what they saw. `confirm` takes the chosen option,
required when there are options, and optional words. The existing rule holds: only a human
or chat carrying the human's words answers an Escalation, because an agent's pick could
grant it an act the human set to `ask` or kept locked. The chosen option's actions are
carried out as that human, so picking a Release offer is the human's start and Go. The
answer is posted on the Task when it names one, as today, and, with a Task or with only a
Project, recorded on the log entry and delivered to the Manager; a second answer is
refused. An Escalation without options is answered yes or
no, as today, and an agent's destructive Escalation is unchanged.

**D9. An Escalation is News for the Flock chat.** Raising one writes an urgent
`escalation` News item carrying the Project, the Task when there is one, the question and
the options. It is owned by no Project, so it reaches the Flock chat, not back to the
Manager that raised it. It is superseded once answered. One with a Task puts its Task in
Needs you, as today; one with only a Project counts toward its Manager's **Waiting on
you** state.

**D10. A rotated Manager knows its grants and what it already did.** Slice 11's rotation
seed gains the grants and the newest 20 log entries, with how many it left out, marking
the undone ones and the open Escalations.

**D11. The log is read and undone at every door (Invariant 1).** The `manager` front-door
RPC pages it newest first, the Project view carries a marker of its latest entry and
count, the CLI's `collie project manager` lists and undoes entries and sets grants, and
the Collie tool that reads a Project's handover returns the grants and the log. "Today" is
counted by the reader from the entries' times, so the host keeps no clock for it
([ADR-draft-the-host-works-only-when-asked-or-told](draft-the-host-works-only-when-asked-or-told.md)).
Desktop labels the side tabs **Log** and **Grants**, never "Decisions" or "Authority",
which name a Task's **Decision** and a Run's **Authority**.

**D12. `merge_shared` is judged at the Go, not at admission.** (Amended 2026-12-14, for
slice 14.) Its default is `own`. D3's admission does not judge it: starting a Merge, a
Release Run that merges alone and waits for its Go, harms nothing, so its start is `start`
(D2) and an answer that starts it `answer`, as before. The host judges it
at each Go instead, where the merge happens, under D10 of
[ADR-draft-a-merge-request-is-released-on-a-humans-go](draft-a-merge-request-is-released-on-a-humans-go.md),
which states its conditions and its harm for Invariant 1, and is asked again at every Go, so a
narrowed grant or a retargeted merge request takes effect at the next one. A granted merge
that lands is logged (D6) by the host, from its own records, with **Revert the merge**
([CONTEXT.md](../../CONTEXT.md)) as its undo: D7's inverse for it starts `revert-merge` with
that merge request. A merge into the default branch stays locked (D2).

## Consequences

- The operator can trust a Project's Manager by degrees, and an act they set to "Ask me"
  becomes one question with the answer pre-chosen rather than a dead end.
- The same grant holds whichever door the Manager uses, because the check sits where every
  door's act is carried out, not in a door.
- Every new wire field is optional: an older Desktop ignores grants, the log and options,
  and its yes to an Escalation with options is refused for want of an option.
- A Manager merges a ready Task into its Project's shared branch with nobody asked, unless
  the human sets `merge_shared` to "Ask me" (D12).

## Rejected

- **A grant for Release or Stage.** Release is the Project's
  [Release policy](draft-a-projects-finished-work-is-released-by-its-release-policy.md),
  carried out by Collie; the operator gives production and Stage Gos. The Manager's grants
  confer no authority to make that decision, and its locks stay unchanged.
- **Telling a Release or Stage by its Workflow's name.** ADR-0029: the `shipping` mark
  and the definition's declaration say what a question or a start does.
- **Checking only the two carry-out paths.** Most of the CLI's run controls call the
  host's RPCs directly, so `heal` at `ask` would not hold from the Manager's pane.
- **Gating every act.** Most acts are reversible or bounded by the Project already.
- **Logging refused acts and record-keeping.** The log is what was done for the operator,
  not noise.
- **Requiring `why` and `evidence`.** Ceremony: an act would be refused for a missing
  sentence.
- **An agent answering a guided Escalation.** It could pick the option that grants itself
  an act its grants leave to the human.
- **The prototype's "Decisions" and "Authority" labels.** They collide with **Decision**
  and a Run's **Authority**.
