# Workflows

Collie ships fourteen workflows. This page is the "which one do I want" level: what each is
for, what it needs from you, and how they chain. The files under
[`workflows/`](../workflows) are canonical for step-by-step behavior: each is a TypeScript
module with its Markdown beside it as content ([the SDK](sdk.md)). Any of them is a fork
away from being yours; see [Authoring](authoring.md).

For what a Workflow, an operation, a Choice or a Run _is_, see [`CONTEXT.md`](../CONTEXT.md).

## Choosing one

A task that is not planning, building a change to a merge request, reviewing, releasing
or staging one, renovating, making a repository faster or an architecture survey is
`general`'s, never `implement` or `plan` stretched to fit. Making a repository faster is
`tune-up`'s, never `implement` asked to: only `tune-up` proves the `performance` outcome.

## How inputs reach a run

Every workflow declares the inputs it needs. Collie infers what it can from the branch
name, the working directory, an open merge request and earlier runs in the same repo, then
asks you only for the rest and shows one confirm line. Two inputs offer a menu rather than
a guess, because guessing them wrong is expensive: `implement`'s work source and `review`'s
target.

## `plan`

**For:** turning a goal you can describe into a spec and tickets someone — or something —
can build from.

**Inputs:** `goal` (what you want), supplied at launch or asked for when missing. A Linear
issue id or URL goes in the goal, alone or with your words around it: the planner fetches
it first. The goal is the only launch question, and the end menu is asked when the plan is
written rather than before it exists.

`onto`, optional, is the branch its build merges into in place of the default branch. The
`implement` it chains or offers as **Implement now** is given the same `onto`.

`then` is `implement` or empty, and is plan's [Reach](../CONTEXT.md): the board's start row
offers **Ask when the plan is written** (empty) and **Build it** (`implement`), the one the
last launch of `plan` in that project chose first. An agent's start gives it, `--input then=`
where unused. With `then=implement` nobody is asked anything: each prompt
tells the planner that nobody is watching, so it decides what is open and records it under
`decided`, and it writes nothing in its checkout: each glossary or ADR change it decides goes
into the ticket that needs it, for that ticket's build to land. The end menu is skipped for
**Implement now** at once. The `implement` it starts is given `then=finish`, so nobody is
asked at its end either. A plan whose tickets cannot be built then fails with why, rather
than asking again.

**What happens:** a planner reads the goal and the repository and decides rather than asks:
it records each assumption under `decided` and as a decision on the Task, names the work's
slug and outcome, which **Implement now** starts `implement` under, then writes `SPEC.md`
and one ticket per slice into the run's `plan/` directory. It asks only for a decision that
is yours alone. A design artifact the work follows is copied into `plan/design/`, and the
spec and tickets name that copy before its URL, so the build reads the copy. There is no
mandatory interview, summary approval, or manual skill handoff. Plans never enter the repository
([ADR-0002](adr/0002-plan-artefacts-live-in-the-run-directory.md)).

A criterion is one the ticket's absence would make false, never a text search. Before a
criterion names a command, the planner runs it on the default branch's head: one that passes
there is labelled a guard, and one that fails there becomes "the branch adds no failure over
the base", naming the failures already present. A criterion for text a ticket adds, such as
a doc, is a reviewer's confirmation that it describes the behaviour as built, because its
presence is true as soon as it is written
([ADR-draft-a-tautology-proves-nothing](adr/draft-a-tautology-proves-nothing.md)).

A criterion that something is faster, smaller or lighter is a Measurement, never a timing
script. The planner writes a benchmark plan beside the ticket, `NN-<slug>.benchmark.json`
in `plan/issues/`, as the JSON [`collie measure --plan`](cli.md#measure) takes: the harness's
`paths` and no `commits` yet. The ticket names it on a `**Benchmark:**` line. A benchmark
plan `collie measure` would refuse fails the Tickets step with its reason, before any
`implement` starts. The Slice that builds such a ticket is told to calibrate the base and
measure its head with `collie measure`, and the final Measurement reaches the merge request.

**Ends with a menu:** and you can answer it in conversation. Telling the planner
"proceed", "implement", "build" or "go" makes it answer the menu with
`collie run answer <run id> "Implement now"` — it starts nothing itself.

- **Implement now** — starts `implement` with this run's `plan/` as the work source, as a
  child of this run: stopping the plan reaches the build, and the build is its own Run with
  its own card. A plan whose tickets name several repositories is one per repository,
  which that `implement` starts; see [Plans that span repositories](#plans-that-span-repositories).
- **Offload to Linear** — the planner files the tickets as Linear issues. It asks once
  which team they go to, and that answer stands for the rest of the run.
- **Refine** — another planner round, as often as you like.
- **Finish planning** — finish without starting implementation or another planning round.

**Its [Flow](../CONTEXT.md)** forecasts **Spec**, **Tickets** and **End menu**, the menu a
run per round. Unbuildable, Offload to Linear and Refine are drawn off the path, each after
the Step before it. Started with `then=implement`, it forecasts Spec and Tickets alone: End
menu is never asked, so it is not drawn. The implement or architecture Run it starts is a
row of its own. There is no Grill and no Second opinion
([ADR-draft-an-implement-slice-is-built-by-its-own-agent-and-handed-back-never-failed](adr/draft-an-implement-slice-is-built-by-its-own-agent-and-handed-back-never-failed.md) D1).

Module: [`workflows/plan.workflow.ts`](../workflows/plan.workflow.ts), with its prompts in
[`workflows/plan.md`](../workflows/plan.md).

## `implement`

**For:** building a change end to end on a branch, a Slice at a time, each checked and
reviewed, and ending at a merge request with a green pipeline
([ADR-draft-an-implement-slice-is-built-by-its-own-agent-and-handed-back-never-failed](adr/draft-an-implement-slice-is-built-by-its-own-agent-and-handed-back-never-failed.md)).

**Inputs:** `plan`, a work source, and `repo`, `then` and `onto`, optional. `onto` is the
branch the work merges into in place of the default branch: the branch is cut from its
head, Integration merges it, the review and nothing to land read against it, the merge
request targets it, and a ticket's **Needs merged:** Change has landed once it is on it.
The Run's Keep going, a recovery and its Slices keep it. It does not need a plan run: inference gathers the three
newest finished `plan` runs for this repo and a Linear issue id in the branch name. One
candidate is taken as the answer; none or several bring up a menu of them plus **Type it…**,
which accepts a Linear id or URL, a path to a plan directory, or a plain description of the
work. What was resolved is recorded with its kind, and the prompts read both
`{{inputs.plan}}` and `{{inputs.plan_kind}}` (`plan-dir`, `linear`, `review`, `findings`, `followup` or
`text`). The host pins the selected IDs for a managed review or findings directory. A direct
start without IDs or with `findings=[]` takes all remaining open or disputed findings.
It refuses an exhausted source. A retry keeps the original selection. The planner and
builders receive the source report reference and only the selected work.

A source that is not a plan directory starts with a **Plan** step. The implementer, on the
`build` agent, writes `SPEC.md` and one ticket per piece into the Run's `plan/`, following
the selected findings or its source instructions in [`implement.md`](../workflows/implement.md), and builds
nothing. The plan is then read like a plan Run's: a plan the reading refuses, one with no
ticket, one whose tickets name another repository, one with a criterion in `SPEC.md` or a
checkbox in a text source that no ticket carries word for word, or a missing selected ID or explicit
work on an unselected finding, goes back to that step with the reason, under the same
no-progress rule as a Slice. The same agent then builds Slice 1. A restarted Run builds from
the plan it recorded and does not plan again.

`repo` is one repository's share of a plan that spans several, as the tickets' `Repo:`
line names it, and `change` is one Change of that share, as their `Change:` line names it:
given them, the build step builds only those tickets and leaves the rest to their own run.
Both are empty for every single-repository run, which builds the whole plan, and for the
parent of a fan-out, which sets them on each Change's run; `stacked` names the Change of the
same repository a run is cut from. See [Plans that span repositories](#plans-that-span-repositories).

`then` says what follows the merge request: `finish` ends there, `release` releases it, and
empty, the default, asks (see **Ends:**). It is implement's [Reach](../CONTEXT.md): the
board's start row offers **Ask at the merge request**, **End at the merge request** and
**Release it**, the one the last launch of `implement` in that project chose first. A start
nobody attends passes `finish`: plan's `then=implement`, and so a Self-improve Run's
Improvements, and each Change run of a fan-out.

**Branch:** named after the work, not the path to it — an explicit `--input branch=`, else
the reviewed branch, else the source branch of an open merge request the work names, else
the `<name>` of a `branch:<base>...<name>` target you gave, else
a new `<your GitLab login>/<task>` from `--input task=`, else, given another Run's own
plan directory, the branch that Run's Task is on until its merge request lands, else a new
one from the plan directory's own name, or the work itself. Nobody is asked for one ([the full order](cli.md#start-a-run)).

**Follow-ups:** **Keep going on this** carries the original work source and the
finished Run's directory. It builds one Slice, `recovery`, on a fresh agent, told where the
Run it follows left its findings and plan; the Slice is checked, reviewed and delivered as
any other. The parent keeps its terminal status and finishing revision
([ADR-draft-a-finished-delivery-names-the-way-back-to-work](adr/draft-a-finished-delivery-names-the-way-back-to-work.md)).

The merge request step calls [`collie run publish`](cli.md#publish-a-runs-merge-request).
The host checks the title, description or note, and commit messages before pushing.
It opens a merge request or notes the existing one and records its URL.
Descriptions name repository commands and results; open questions omit internal ticket names.
The Run's record retains the ticket names and assumptions.
Tune-up uses the same publishing command after its measurements and checks finish.

**What happens:** a plan is built a Slice, one ticket, at a time, in the order its `Blocked by` lines and prerequisites allow, each after
the default branch is merged in; a conflict goes into the Slice's prompt. Slice 1 is built on
`build`, and each later Slice on an agent of its own, `build-<ticket>`, which takes over
from its Quiet predecessor and reads only the trimmed Hand-over: the ticket, one line per
accepted Slice, the Checks, the branch and head, and the Task notes. A Slice's agent fixes
whatever it meets, including a Check that already failed before the branch. After each
round Collie checks that the head is pushed and runs every Check not left to CI on it, with
no rerun and no baseline. Whatever failed, or a Run that names no Check, goes back to the
same agent as the next round; an Output that does not decode goes back with its problem.
Once the Checks pass, one fresh reviewer, `<ticket>.r<round>.review-<seat>`, reviews what the
Slice changed since it started; no reviewer runs while a Check fails. Its blocking findings
go back to the Slice's agent as the next round, except one about the merge request's
description, marked `forge: true`: no commit changes that, and only `deliver` may update a
merge request, so it is carried to `deliver`, once however many reviews raise it, and the
Run's record says so. The whole-change review at the gate carries such a finding the same
way, and owes no further review for it; with nothing to land, the carried findings are
dropped with a line in the record. A finding the agent disputes asks you:
**Reviewer stands** hands it back, **Builder stands** drops it for the rest of the Run, and **Hold**
parks the Run until a resume asks again. The Slice is accepted when its Checks pass at its
pushed head and the review is clean. The Run parks `no-progress` when the same
failure comes back with nothing it points at changed, after 3 rounds that each bring back a
failure from the round before, or after 6 rounds; a resume, or a finding dropped by
**Builder stands**, gives the Slice a fresh budget. Once every Slice is accepted, the agent
`deliver` takes over from the last builder with the trimmed Hand-over and opens the merge
request (D4). Collie then waits for the pipeline at the pushed head, reading the merge
request every 30 s for up to 2 hours. Forge errors are retried for up to an hour. A missing
merge request URL, a blocking finding such as a refused wording, an unpushed head or a red
pipeline goes back to `deliver` as the next round, `mr.round-<n>`, under the same
no-progress rule, except that a `forge: true` finding `deliver` reports is judged by
whether the merge request's description, read from the forge each round, changed since the
round before; a description the forge will not give counts as unchanged. Once the pipeline is green the Run goes on as `then` says: `finish` ends
at the merge request.

**Outcome.** `--input outcome=bug|refactor|investigation|docs|migration|feature` says what
kind of result this run has to prove, and so what evidence closes it — see
[Outcomes](cli.md#outcomes). `plan` settles it while it writes the spec and forwards it, so a
chained build is never asked again. Left empty, a run is held to its checks and nothing
more: unclassified work is not a feature by default, and asking
documentation for a feature's evidence would ask for tickets that do not exist.

**Checks.** A run is held to the checks it started with: `--verify`, else the project's
`.collie/verify.json` as the run's base has it, else the ones remembered for its remote, else
the user's `verify.json`. The base is the ref a checkout for the run is cut from, so a
checkout that is behind, ahead or has uncommitted edits does not decide them
([ADR-draft-a-runs-checks-are-read-where-its-checkout-starts](adr/draft-a-runs-checks-are-read-where-its-checkout-starts.md)). Where none of those names any, the builder names the repository's checks
before it changes anything, from its `package.json` scripts, a Makefile or its CI config,
each with `collie run intent verification`. Nobody approves them, and the merge request
lists each with its command ([ADR-0055](adr/0055-a-run-never-asks-to-run-its-checks.md)).

**Ends:** with the merge request, then a question where `then` is empty. Once the merge
request is open and its checks left to CI are settled, the Run asks **What next?**, named
`next`, naming the merge request, with three answers:

- **Release** starts a [`release`](#release) Run of the merge request as this Run's child,
  in this Run's own checkout and held to its Checks, and waits for it. The Run ends with
  `<merge request URL>; <the release's result>`, and a release that fails fails this Run
  with its reason. While the release waits on the review and the go, which can take days,
  this Run and its implementer stay live and idle.
- **Stage** starts a [`stage`](#stage) Run of the merge request as this Run's child, in
  this Run's checkout, and waits for it. Its result or failure reason is recorded, then
  **What next?** is asked again as `next-2`, `next-3`, and so on, with the same three
  answers. Each Stage child is named `stage-<n>`. A failed Stage child leaves the implement
  Run asking what next, and that question names it and its reason, as in `<merge request>
  is open. stage-1 failed: <reason>. What next?`; **Release** and **Finish** still end it as
  above and below. Where that Stage's checkout was refused, the Run asks whether another
  would still be refused, by the same resolution and cutting nothing, both before it asks
  and when **Stage** is picked. While it would, **Stage** is left out, and the question
  says why: `Stage is not offered: <the refusal>.` **Check Stage again** takes its place
  and asks what next again, with **Stage** back once the refusal is gone. A Stage that
  failed for any other reason is offered again.
- **Finish** ends the Run with the merge request URL.

Where the merge request targets one of a Project's
[shared branches](using.md#a-projects-shared-branches), with `then` empty or `release`,
the Run asks instead `<merge request> merges into <branch>: Release and Stage happen on
<branch>'s final merge request. What next?` with **Merge**, which starts a `release` child
with `ship: merge`, and **Finish**.

`then=finish` ends at the merge request and `then=release` starts the release, without
asking. A merge request set to merge itself once green is not asked about: the Run ends at
it. `then` has no `stage` value: an unattended Run never starts a Stage child.
A succeeded Run with a merge request also offers **Release**, **Merge** and **Stage** on its
card, through `collie run action` and in chat, so it can be released, merged or staged
later; once its merge request has merged, or anybody recorded what became of the work, none
is offered. **Release** and **Merge** both start a [`release`](#release) Run, with `ship`
`release` or `merge`, and each says before it starts what it will do: Release merges, tags
and deploys on the human's go, and Merge only merges. A ready card's primary is
**Release**.

A Run started before this release on the implement path it removed and already at **What
next** asks it again, and one started with `then` `release` whose Release child had started
waits on that child; one that had not started building is built in Slices. Any other fails
when it replays, saying so; **Keep going on this** builds on what it left.

The gate, CI fix rounds and Flakes that [`tune-up`](#tune-up) delivers through are
described under [Delivery](#delivery).

**Its [Flow](../CONTEXT.md)** forecasts **Build**, a run per Slice, then **Checks**, **Merge
request** and **What next**. A source that is planned first draws **Plan** before Build. With `then`
set to `finish` or `release`, and once its merge request reads that it merges itself,
**What next** is never asked, so the Run forecasts without it. A plan that spans
repositories forecasts again once it is read, to **Change runs** alone, a run per Change.
**What next** has a run per question, and each Stage Run and the release Run it starts is a
row of its own.

Its implementer, once Exhausted or past its `upTo`, is followed by codex `gpt-6.2-sol`
before your own `fallbacks`.

Module: [`workflows/implement.workflow.ts`](../workflows/implement.workflow.ts), with the Slice
path in [`workflows/slicing.ts`](../workflows/slicing.ts) and its content in
[`workflows/implement.md`](../workflows/implement.md).

## Delivery

The gate and the merge request step [`tune-up`](#tune-up) delivers through, from
[`workflows/delivering.ts`](../workflows/delivering.ts).

A Run whose gate passed with nothing to land completes without a merge request: its branch
has no commits over where it leaves the default branch, the same base the gate's baseline
runs at, and nothing uncommitted, as when a ticket is proved met by work already merged. The
merge request step does not run and **What next?** is not asked. The Run ends with, and its
log records, `nothing to land: no commits over <base>, where this branch leaves <default
branch>, and nothing uncommitted`, and its card offers no follow-up. A branch with commits
that cannot be pushed parks for repair, as below.

A delivery the Merge request
step's agent left undone — the branch not pushed, no merge request URL, or a
blocking finding — does not fail it: the Run parks at Merge request with the reason, and a
resume asks that agent again, told of the merge request already open. Its `minor` findings
never stop the step: each is recorded in the Run's record as `unsettled: <title>`, and all of
them go onto the merge request as one note from Collie. Nobody is asked along
the way: the human verifies the work in the merge request, before it lands. Where a failed check's
output names the tests that failed (bun test's does), the gate reruns each of those tests
once, alone, on the same tree. A test that then passes is a **Flake**: it is not handed to a
fix and never counts as a pass, and the merge request names it under **Open questions**.
A test the branch adds or changes is never a Flake: one that fails, then passes alone,
is still the Run's own and goes to the fixes, its finding saying it passed alone, and it is
not run at the base. A failed check whose output names no tests is re-run whole once instead, since a check
that fails and then passes is a flake. The gate then hands
what a check could still prove to the builder for up to four fixes; a reviewer's
judgement or an Output's claim is not handed over, since no fix moves it. Before any fix, each
test still failing after its rerun is run alone once where the branch leaves the default
branch. The merge request names each test that fails there too, with that revision, as
failing before the Run's changes, and a check whose every such test does is not handed to the
implementer; a test that passes there, or that the base does not have, is the Run's own. A check
whose failures name no tests has no baseline and is handed to the fixes. A fix that changes nothing and disputes every finding it was
handed ends the fixes, since another would check the same tree: the outcome stays unproved,
and the merge request names each disputed gap with the fixer's reason. A check is not run whole
again on a tree it failed on: after a fix that left the tree's content as it was, whether
or not it committed, nothing runs and the round is read from the records already on that tree, and a check whose
failures named tests is read from its runs alone and at the base rather than rechecked. A
check re-granted with another command or directory still runs. When the four fixes run out
with a check still failing and no stall, the Run is parked "Outcome unproved after 4 gate
fixes …", naming the gaps; repair the checks and resume it, and a resume from that park runs
each check still failing whole once more, since a repair can be outside the tree. A gate fix lands after the last
review, so the merge request says it was not re-reviewed. What the Run could not settle —
checks still unproved, disputes from gate fixes, and the assumptions
an implementer made where the spec was silent — goes into the description under **Not
settled by the run**, and the merge request opens anyway.

Once the `mr` step has pushed and the merge request is recorded — opened by the step, or
found from the Task's branch by the merge watch — the head it delivered has a pipeline.
The step reads the branch's head on `origin` before its agent runs; where that is the
checkout's `HEAD` after it, the push sent nothing, because the build's or a fix's push with
`ci.skip` already carried that head. Collie then starts a pipeline on it, unless one that
was not skipped is there: on GitLab the merge request's, else the branch's, and on GitHub
none, since Actions run on every push. The Run's record says `pipeline: started <url> on
<sha>`, or that the head already has one. Where GitLab refuses both because the project's CI
gives that head none, the record says so with GitLab's message and the run goes on; any
other failure parks it at Merge request with the forge's reason, and a resume tries again.
Then each check
[left to CI](cli.md#what-collie-may-run-itself) is proved by its pipeline job on the merge
request's head, which must be the checkout's `HEAD`. The run reads the job through the
forge every 30 s while it is pending or running, and its log and `collie run checks` say
which check, job and commit it waits on. A pass is recorded as a verification of the check,
with the job's URL; on GitLab a merged-results pipeline counts for the head it was built
from, and records the merge commit beside it. A job that failed, was skipped or cancelled,
is missing from the pipeline, or has not finished after 2 hours parks the run unproved,
naming the check, the job and the commit, and a resume waits again; a job already recorded
is not recorded twice. A job missing because the merge request conflicts with its target
branch, by the forge's word, is that conflict and not a missing job: the run parks unproved
saying the merge request conflicts with its target branch and its branch must take the
target. A job missing while the forge has not yet said whether it can merge is waited on as
pending. A merge of the merge request while the run waits stops it, through
the merge watch, and records nothing for the job.

A failed job is settled before anyone fixes it. The run first reads the same job on its
target branch's newest commit, then, where that does not settle it, where the branch leaves
its target branch, or on the target branch's latest pipeline where that commit has none. On
each it compares the failed jobs of both pipelines and the failed tests each job's log names.
Only where the job failed there too, every other job that failed on the head failed there
too, each of them names a failed test, and every failed test on the head failed there, is
the failure not the run's. On the target's newest commit it is the target's: the merge
request and the run's log say so, naming the target branch, its commit and the jobs. Where
the branch leaves its target, it failed before the run's changes: they say so with the
commit and the jobs (ADR-0034). Either way the job gets no fix. A job that names no failed
test is never excused, and neither is an aggregate job that failed alone. A job still
pending, running or missing on the target's newest commit does not count, and anything else
where the branch leaves it — no merge-base, no pipeline, no such job, any other result —
makes the failure the run's own. Where only some of its failed tests fail on the target's
newest commit too, its fix round names which ones are the target's.
That job is then retried once through the forge; a pass on the retry is a Flake, named on
the merge request and the log with the tests its failed attempts named, and recorded as the
check's proof, which counts for each of those tests the failed attempts that named it. Not where the failed
attempt's logs name a failed test of the branch's own — one whose file the branch adds or
changes since its merge-base with the target branch, or whose name holds a string of 16 or
more characters a line the branch adds holds: that job is failed, and its round's prompt
names the test and says it passed only when retried. A job the forge says was already
retried, by anyone, is read the same way. A job that still fails
starts a **CI fix round**, `ci-fix-<n>`, on the builder: its prompt names every failed
check with its job, the job's URL and the forge adapter's command for its log, and has it
push without `ci.skip`. The run then waits on the job again on the new head commit, and the
merge request is updated by that push, never opened again; a note on it says the fix
landed after the last review and was not re-reviewed. A round that pushes no new commit
parks the run saying so. A round that changes nothing and disputes every failure ends the
rounds by the gate's own rule: the dispute is named on the merge request and the log, the
check stays unproved, and the run completes. The rounds stop at the gate's limit of 4;
after the last, a job still failing parks the run unproved, naming the check, the job and
the commit. The CI fix loop is kept apart from the gate's: what fails, how it is read
again and the steps a replay depends on all differ, and only the round limit and the
dispute rule are shared.

Checks still unproved after the gate's fixes park the Run with **Checks** failed, and a
resume runs them again.

## Plans that span repositories

Most plans worth the name touch more than one checkout: a backend contract, its generated
client, a frontend. `plan` writes one plan directory for all of it, and every ticket in it
carries a `**Repo:**` line — the checkout it changes, relative to the plan run's root and
as it is on disk, or `.` when the root is itself a repository.

A `plan` or `architecture` started from the Home runs at the
[Projects root](../CONTEXT.md) — `workspace=projects-root` — and its agent is told the root
is not a repository: it finds the repositories under it, and each `Repo:` is relative to it.

A ticket may also carry a `**Change:** <name>` line beside its `Repo:` line, to put it in a
merge request of its own: one a reviewer should read apart from the rest of its repository's
work. Every ticket of one repository and one Change is built on one branch and lands in one
merge request. A ticket without the line is in its repository's default Change. A Change is
its repository and its name, so `schema` in `api` and `schema` in `web` are two Changes. A
name git would refuse in a branch name stops the hand-off, quoting the ticket, and so does
`schema` in `api` beside a repository called `api--schema`, since both would be run as
`api--schema`.

A ticket may need a Change another plan's Run is building merged before it is built. It
names that **Prerequisite** on a `**Needs merged:**` line: Run ids separated by commas, each
followed by that Run's Change name, or by nothing for its default Change, like
`**Needs merged:** run-ac644eef card, run-e15f4a62`. The Change is always in the ticket's own
repository. A ticket of the same plan goes on `**Blocked by:**` instead, and another
repository's release is cego/collie#338's. The Run building the ticket builds every other
ticket it can first. Then it waits, and its card reads `Waiting for <run>'s <change> to
merge.` It checks every 5 minutes, spends no model tokens, and ends on a Hold or a Stop. A
Prerequisite has landed once its merge request has merged and its merge commit is on the
default branch. The Run then merges the default branch in and builds the ticket on it. Each
check reads the ticket again, so taking the entry off the line is how to go on without it.
The wait needs you only when it can never end by itself: the named Run is not on this host,
or is this Run or one it came out of, or ended with no merge request for that Change, or that
merge request closed without merging. The Run then parks as a failed Step that names the Run,
and resuming it reads the ticket again. A wait past 2 days parks as overdue, as any wait on a
person does. See [ADR-draft-a-change-waits-on-another-runs-change-to-merge](adr/draft-a-change-waits-on-another-runs-change-to-merge.md).

A plan is single-repository only when its tickets all say `.`, or carry no line at all, and
are all in one Change. A plan whose tickets all name one repository _by path_ is not one of
those: that repository is somewhere under the root, and its run has to be rooted there. A
plan of two or more Changes fans out, even when they are all in one repository.

Every other plan fans out, whether **Implement now** hands it to `implement` or you start
it yourself from the plan's root with `collie run start implement --input plan=<the plan
directory>`. That `implement` cuts no checkout of its own and builds nothing itself: it
starts one Run of itself per Change, each from its repository's checkout under the root,
each with the shared plan directory, `then=finish`, its own `repo` and `change` and every
other option it was started with — `risks`, `outcome` — and all on one branch name: the
`branch` you gave, else `<login>/<task>`, else one named after the Run that fanned out, so
the sibling merge requests are findable by it. A named Change's run appends `--<name>` to
that branch. Each is held to its own repository's `.collie/verify.json` at that
repository's base, else the checks remembered for its remote, else the ones its builder names. See [Change run](../CONTEXT.md) for the term.

They start in **waves**. A Change's run starts once every Change its tickets are blocked by
has been built; Changes that block nothing start together. Ticket order inside a Change is
that run's own business, as in a single-repository run. A Change blocked by another in its
own repository is **stacked** on it: its branch is cut from the blocker's pushed branch, and
its merge request is opened against that branch, so it shows only its own work. When the
blocker merges, even by hand, the host retargets open requests still stacked on that
branch to the blocker's target and logs why on their owning Runs. It reads back the
forge's answer and leaves a target already changed alone. Only a source branch in
the same repository can be a blocker. Shared branches retain their own merge flow.
[Release sets](adr/draft-a-release-set-tags-once.md) use the same write. A Change blocked only by other repositories' Changes is cut from the default branch.
The
`implement` that fanned out is their parent until the last one ends, so stopping it stops
them, resuming it goes on with the ones it already has rather than starting them again, and
its result names what each repository ended as.

- **A repository that did not build** fails, as a single repository does, so no wave
  starts on work that is not there.
- **A repository that fails or cannot start** starts no further wave. The others in its
  wave are left to finish, and the parent fails naming the repository that stopped it and
  the ones that never ran.
- **A plan the fan-out cannot run** starts nothing. Picked as **Implement now**, the reason
  is recorded and shown on the Run, and the menu comes back; started directly, the start is
  refused with it before any Run is admitted. The same reading checks
  the tickets when the planner writes them, and a plan it refuses goes back to the planner
  once, so most of these never reach the menu. The reasons are a cycle between Changes or
  between one Change's tickets, a `Change:` name git would refuse in a branch name or that names another repository, a
  ticket with no `Repo:` line where its siblings have one, a repository with no checkout
  under the root — Collie does not clone — a `Repo:` that is not a path under the root, two
  tickets wearing one number, or a "Blocked by" line naming something that is not a ticket
  of this plan. The `Repo:` rule is why the line cannot be absolute or contain `..`: it
  becomes the directory a run is rooted at and a branch is cut in, and a plan is prose an
  agent wrote. A ticket number is a word that is nothing but digits: unpadded ones are fine
  (`2` finds `02-…`), and the digits inside a word like `v2` are part of that word, not an
  edge.
- **A card does not fan out.** The plan's own offer on its card, and `collie run action`,
  refuse a plan that spans repositories and name the start that does:
  `collie run start implement --input plan=<the plan directory>`.

A workflow of your own can fan out the same way with the SDK's `planReposOf`
([the SDK](sdk.md#a-workflow-made-of-other-workflows)).

## `review`

**For:** getting one complete review of a change you did not necessarily write.

**Inputs:** `target` — a merge request (anyone's, from any directory), a branch diff, or
the working tree, chosen from a menu. `plan`, `previous` and `risks` are optional: a spec
to hold the change to, an earlier review run to compare against, and extra axes to apply
on top of the complete review (`--input risks=security`) where this change has a risk that
earns one. `outcome` is optional too, and `implement` forwards its own: it names the one
judgement field the reviewer is asked for — `scope_met` for a feature, `behavior_preserved`
for a refactor, `supported`, `accurate` or `compatible` — which is the field the gate before
the merge request reads ([Outcomes](cli.md#outcomes)).

**What happens:** one reviewer reads the target and writes the review — the whole spec, the
whole change, and the code around it. Where a fork seats more than one reviewer, a
synthesis then reconciles what they wrote into the one review a human reads; a lone
reviewer's review is that review — findings deduplicated across models, disagreements
settled against the diff, and anything that cannot be defended listed under `dropped` with
a reason — rendered to `review.md` in the run directory, which is what you read and what
**Post to MR** sends. The shipped review has one reviewer; a fork that wants another adds an
entry to the list in `workflows/reviewing.ts`, not a new step.

The reviewer is shown each recorded check with whether a failing run of the same command was
recorded on an earlier tree, and raises a new test never seen failing. A
[Tautology](../CONTEXT.md) is a `blocker` where it is the only proof of a criterion or a
promised check, and a `minor` otherwise. The synthesis drops a finding that only repeats the
goal or the diff.

Every `blocker` and `major` has to say **where** and **why**: a `file` it is about and a
`detail`. One that says neither goes back to its own reviewer once, rather than to the
implementer. The file does not have to be one the change touched — an unchanged caller the
change breaks is exactly the blocker worth raising. Minor findings are exempt.

**Ends with a question:**

- **Fix findings** — handed, through the one sender, to the implementer already live in
  this workspace where there is one, so no second agent works the same checkout; otherwise
  an implementer of this run's own, given the findings, which fixes them in the reviewed
  branch's checkout — the one git already has for it, or one cut from the branch. That
  checkout is recorded as this Run's own, so the fixer, every later reviewer and every
  verification of the Run work there
  ([ADR-0054](adr/0054-a-reviews-fix-works-in-the-reviewed-branchs-checkout.md)). Before
  the first question the review asks whether that branch can be established. A target with
  no branch to fix — another project's merge request, one reviewed from a checkout with no
  remote, `HEAD`, a sha range — is offered neither fix option, and the question says why.
  **Fix findings** stays only where a Run this one came from may have a live implementer
  to hand the findings to. Where the checkout is refused when the fix starts, neither fix
  option is offered again, and the next question says why. Where the branch has an open merge
  request, the fixer pushes each round's commits to it — plainly, never forced, and not where
  the merge request merges itself once green; it never opens or edits one, or comments. A
  fix Collie ran is reviewed again at once, and the rally
  goes on by itself, through the same `settleRound` as implement's, until nothing blocking
  is left, a round raises the same blockers, a dispute stands unanswered, or four rounds
  have run. Then the menu comes back. A hand-off to a live implementer offers **Review
  again** instead, for when it is done.
- **Fix findings in a full implement run** — chains `implement` with this run as the work
  source. The build is placed on the branch this review was pointed at — a branch target's
  head, or a merge request's source branch — read from the review's own Run.
- **Post to merge request** (or **Post to pull request**) — sends `review.md` to the merge
  request it reviewed, verbatim and as a single note, and approves it where nothing live is
  left to fix. Offered only where the target is a merge request, on either forge.
- **Don't post** — ends the run.

Its Flow forecasts Review and What next, with Synthesis between them when a fork seats
multiple reviewers. Fix findings is drawn off the path; each review and menu round keeps
its own run. Implement starts a separate row in the same Task.

**Actions:** **Improve** (`review-improve`) is a selecting (`many`) offer over open or
disputed findings at the current head of an MR you authored or a branch owned by one of your
Tasks. Invoking it requires explicit finding IDs; a direct legacy `review-improve` start
without IDs takes only the remaining actionable findings at that head. Only the selected
findings go to the fixer and the re-review's fix obligations; unselected findings keep their
ID, judgement, head and note in the ledger and remain actionable on the resulting Run. One
Improve runs at a time per change. **Investigate further** and **Plan this** are
single-finding (`one`) offers that bind the child's `goal` from one actionable finding's
evidence, location and review report reference and mark that finding as taken.

Module: [`workflows/review.workflow.ts`](../workflows/review.workflow.ts), with its prompts
in [`workflows/review.md`](../workflows/review.md).

## `renovate`

**For:** the month's dependency chore on one repository, end to end: every Renovate Bot
merge request merged or accounted for, a version tag whose pipeline published or deployed,
and the repository checked off the team's shared Renovate issue.

**Inputs:** `repository`, an existing local checkout or a GitLab or GitHub repository URL,
which is cloned through its forge — empty means the workspace the run was started from. `team`, the Linear team whose
Renovate issue this run records itself on — empty falls back to `linear.team` in your
`config.json`, and the run asks once when neither is set.

**Needs:** Helle credentials in `~/.config/helle/env` and a Linear MCP in Claude Code —
see [Optional integrations](using.md#optional-integrations). The run is refused at start,
with the fix, when the credentials are missing or Helle refuses them.

**Checkout:** its own, and unlike `implement`'s it is **detached** at the repository's
default branch with no branch bound to it, because the run moves across every Renovate
branch it merges. Your own checkout is never touched or switched. See
[A run that roams across branches](using.md#a-run-that-roams-across-branches).

**What happens:** the run binds the team's Renovate issue and appends the repository to its
checklist unchecked. Where several issues match, it takes the one whose title names the
current month or cycle, else the one with the earliest due date, else the newest, and says
which and why on that issue and as `picked_because` in its Output. It then assesses the whole batch of Renovate merge requests, read only,
and decides whether the repository is a package or an application, and, for an application,
which applications it deploys and which jobs deploy them to stage. An application whose Assess
names neither an application nor a stage deploy job fails there, holding no claim and with
nothing batched, staged or merged. Once it has said there is something to land it blocks — at
no token cost — until it holds its Helle claim, resolved as [Release](#release) resolves its
own: the repository's own Helle project alone where Helle has one by its name, otherwise the
project of every application and stage deploy job Assess named, or the projects a
`.collie/helle.json` declares instead. A package claims with no applications or jobs, so
only its own project or its `.collie/helle.json` count, and a repository that is already up
to date takes nobody's turn. Where Helle needs no project for any of them, the run
says so and goes on without asking. Where a claim cannot be resolved — a name Helle has no
project for, or one that matches two — it asks, before anything is batched, staged or merged,
with the reason: **Try again** (recommended) claims again, **Renovate without a Helle claim**
goes on holding none and records why — leave to go on, not stage to itself, since another
holder keeps its turn — and **Finish** fails the run with nothing merged,
holding nothing, so **Renovate again** is offered.
For an application it then gathers every update into one batch branch and merge request,
deploys the batch to stage and proves it there — rolling stage back to the latest stable
release, reading the logs `renovate.logs` names, fixing the batch and redeploying, on its
own, when it does not — and waits for another team member's approval before merging the
batch. It asks for that approval once with its harness's question tool, so the question is
on the Run, where a teammate or you answer. A package never reaches those three steps at all, and its merge requests are merged
one at a time under the same claim, fixing conflicts and routine dependency fallout on each
merge request's own branch.
Either way it then chooses a version from the whole diff since the previous tag, tags
annotated with changelog-style notes (and creates a GitLab release only where the repository
is a package), waits until every job of the tag pipeline has finished except manual jobs that
deploy to production, and checks the repository off. Production deploy jobs are yours: the
run never plays, retries or asks about them, and names each, with its URL, as `prod_jobs`
in its release Output.

A package ends there: it gives the claim back once Record the result is done, and is never
watched for production, since nothing deploys it. An application holding the claim then
waits, at no token cost and with no agent turn, until the
forge shows production carries the default branch's head as it was right after the merge
step, read through the same deployments a card's `in-prod` comes from. Whatever the Output
names, an older deployment, a failed one, a forge that cannot be read and a repository with
no production environment all keep it waiting. A repository whose forge lists no production
environment parks it as Needs you, under `production-absent`, which never heals: "Waiting for
production: the forge lists no production environment for `<url>`, so nothing can show
production carries `<sha>`. The claim on `<slug>` is held.", naming any job left to play
too. The park lasts while the forge cannot be read, and goes once the forge lists a
production environment, deployed or not. With a job left for you to play, the run
parks as Needs you: "Waiting for production: play `<job>` at `<url>`. The claim on `<slug>`
is held until the forge shows production carries `<sha>`." With no job named, nobody has to
act, and the card stays under Working: "Waiting for production to carry `<sha>` of `<url>`,
holding the claim on `<slug>`." While it waits its turn for the claim in Helle's queue, the
card says so too, under Working: "Waiting for its turn for the Helle claim on `<slug>`, at 2
in its queue." A stop or hold ends the
wait with the claim kept, and a restarted host goes back into it. A run holding no claim
does not wait either, and like a package its result names the production jobs left to play.

Helle is released once production carries the merge, once a package is recorded, and also when a batch nobody approved ends it
with nothing merged. A run that fails keeps the claim, since what it guards may be
half-done, and so does a stage that was not proved: nothing shows stage is back on its
stable release. The run says `claim retained; recovery required` beside where it failed, and
**Recover the retained claim** starts a renovation of the same repository that takes the
claim over, first stopping the failed run and every child it started as `run stop` does,
waiting for them to stop, and closing their agents again. An agent that will not close, or
a run still in the middle of a step, stops the takeover rather than being left to work on.
A run that fails holding no claim offers **Renovate again** instead: the same repository,
team and issue, in the checkout the failed run left, which the new run takes over while it
holds nothing to lose ([A run that roams across branches](using.md#a-run-that-roams-across-branches)).

**On GitHub** the procedure is GitHub's, from its own content file, and the agent never
runs `glab` there. Renovate's pull requests are the ones Renovate Bot opened. A repository
is an application where it has a deploy workflow or a `staging` or `production`
environment, and a package where it publishes from a tag or release. The batch pull
request is gated by its required checks; stage is deployed by dispatching the
repository's own Actions deploy workflow on the batch branch, and rolled back by the same
workflow to the ref production last deployed successfully. The approval is an approving
review on the batch's current head by someone other than this Run's own `gh` login, a
Renovate pull request is merged only at the head that was reviewed
(`--match-head-commit`), and a package's release is a GitHub release.

**A blocked stage** is one stopped before it tests anything — an empty stage secret, a
deploy job that cannot start — which no fix on the batch branch clears. The stage agent
reports it as `blocked` and never asks you itself; the run then asks `stage-blocked` (`stage-blocked-2` and on for a
stage blocked again), naming the blocker and the batch merge request, with two answers. **stage-again**,
recommended, runs the stage step again once you have fixed the blocker; approval and merge
still wait for a proven stage, and a stage blocked again asks again. **leave** fails the
run naming the blocker, with nothing merged, the batch merge request left open and the
claim kept, so **Recover the retained claim** is offered. Proving on the default branch
instead is never offered: it would merge before stage is proven, where the default
branch's pipeline may start production deploys on its own, and renovate has no gate for
that — the `release` workflow's **Merge, tag and stage** is that path. A batch step that named no merge request, or one whose forge URL, as a browser opens it, does not read back as the same merge request with its host and project, gives
the question no batch to name, so a blocked stage then fails the run at once, naming the blocker and that no merge request was named.

**It asks you** at the points where asking is the work: a breaking or substantial
migration, an update that cannot be merged safely, a bounded retry that made no progress,
a failing tag pipeline job other than a production deploy. The Helle claim is held through
every one of them. A run with no open Renovate merge requests reports the repository up to
date, creates no tag, and still leaves the checklist correct.

**Ends:** with the repository checked off, or with what stopped it. There is no menu.

Its Flow forecasts Bind the Renovate issue, Assess, Claim, Merge, Tag and watch the
release, Record the result, and Watch production, which a package never reaches. An application's path also includes
Batch, Stage and Approval before Merge. Merge has one run and one agent turn per Renovate
merge request, on the same conversation. Each turn preserves the approval and held-branch
rules and returns newly discovered requests for turns of their own. The application batch
is merged once; later turns settle each original request against that merged batch.
Recording still precedes the final wait for production, so the shared issue is updated
while the claim remains held.

Module: [`workflows/renovate.workflow.ts`](../workflows/renovate.workflow.ts), with its
content in [`workflows/renovate.gitlab.md`](../workflows/renovate.gitlab.md) for a GitLab
repository and [`workflows/renovate.github.md`](../workflows/renovate.github.md) for a
GitHub one.

## `release`

**For:** one merge request taken the rest of the way, on your go (or on the host's merge go
under an `automatic` Project's **Release policy**): merged at the head its
review approved and its checks proved, tagged, and the tag read back on origin. A
**package** ends there. An **application** goes to stage, from its merge request before the
merge or from its tag after it, and to production on your go.

**Release policy:** in a Project whose Release policy is `automatic`
(`collie project manager <project> --set release=automatic`), the host starts one Release
Run per Task for eligible finished open merge requests (grouped in stack order with
tag-once behaviour) and gives the `merge` Go itself while the policy and current head,
target, approval, review and mergeability proof hold. Switching back to `manual` restores
the human Go, including for a Release Run already waiting. Stage, deploy and explicit
human exceptions (including a missing Helle claim) always wait for the human. Each
automatic start and Go is logged in the Project's Manager log with host attribution, `why`
and `evidence`. In an `automatic` Project, `implement` ends at its merge request without
asking "What next?" unless `then` was given.

**Inputs:** `mr`, the merge request or pull request, picked from the same target menu
`review` offers ([Reviewing someone else's merge request](using.md#reviewing-someone-elses-merge-request)),
or a set of them; and `ship`, optional: `release`, the default, or `merge` to merge it and
stop.

**On a shared branch:** a merge request whose target is one of a Project's
[shared branches](using.md#a-projects-shared-branches), by the forge or by the `onto` of a
Run that carries it, is not released alone. A start, from Desktop, the CLI or an agent, fails
before it claims, stages or writes anything, saying
`Release and Stage happen on <branch>'s final merge request`, and Implement offers neither
**Release** nor **Stage** on it, as a follow-up or at **What next?**. One such merge request in a set fails the whole set. `ship: merge` is not
refused, so **Merge** stays offered.

**A set:** `mr` takes several references, separated by spaces or commas: URLs, `mr:`
targets, `owner/repo#n`, or `!n` in the project the start is made from. Each is resolved to
its MR id, and one named twice is released once. A start naming one that is no merge
request is refused, naming it, before anything runs. The set is what you named: no other
merge request of the Task is added. Each merge request of the set is released by a Release
Run of its own, a child of this one, started in stack and wave order: one whose target
branch is another's source branch waits on it, and so does one a fan-out's Change run opened
on each of the set's merge requests whose Change is in an earlier wave of the same plan. A
waiting one is started only once those Release Runs have merged theirs, costing nothing
meanwhile. Merge requests that wait on each other are refused.
The set lands only on each repository's default branch, read from the forge before any
child starts; where it cannot be read, the set fails naming the repository and starts
nothing. Following each merge request's target through the set's source branches in its
repository, one whose stack reaches a shared branch, or a branch no merge request of the
set merges, is **left out** before anything merges, with every one stacked on it: tagging
the default branch could never carry its work. Once the merge requests a stacked one waits
on have merged, the set reads it again. If the forge has retargeted it to the default
branch, it starts; if it still targets its blocker's branch, the set retargets it there and
logs `retargeted <mr> from <branch> to <default>` before its Release Run starts, so its
review, Checks and Go are on what lands. One someone retargeted elsewhere meanwhile, or
whose retarget the forge refuses, is left out with that branch or the forge's answer.
After a squash merge the retargeted merge request may show its blocker's commits again and
conflict; its Release Run repairs that and asks for a fresh Go.
For merge requests in another repository, the set uses that repository's checkout under
the Projects root for its merge children and tag Run.
Each child keeps its own review, Checks, Go at its own head and Helle claims. Its Go is
withdrawn when its head or target changes. It merges and ends **merged**, without tagging,
staging the tag or asking for production. Once every child of a repository has ended,
the set starts one more Release Run for that repository, entering at Tag. It tags once
over all the children that merged, proves the tag carries every merge and, for an
application, stages the tag and asks for production once. A repository with nothing merged
gets no tag. A pending Merge Go or Production Go in one repository does not delay another
repository's tag Run. Failed or open children do not hold back a tag over the others' merges. One
waiting on a release that failed, or on a merge request left open, is not started. The Run
ends saying how many released, failed and were not started, and how many were left open
or left out, naming each, and fails where one failed or was left out, once the rest are
released and tagged. A failed child offers **Release again** with its
one merge request. The set's Run never offers the whole set again. The board's
**Release set…** offers a Go for each ready head. A merge child checks the human's
selection against its own request and head. It asks again if an approver recorded
at selection has withdrawn or the host could not read the approvers then. In a set started directly
or by an agent, each child asks for its Go.

The set fills `merge_only=true` on its children. Each repository's tag Run starts with
`together` naming the merged merge requests its tag must carry. Both are hinted `internal`:
no offer or start form asks for them, and an offer refuses a value for either. `collie run
start` still takes them; a normal start needs neither. A set's application needs stage deploy
jobs on its tags. Without them, its merge child refuses to merge.

`ship: merge` merges one merge request and stops: the same checkout, head proof, review
wait, Go (**Merge**, whose question says nothing is tagged or deployed) and Helle claim as a
release, and no tag, stage or production. Unlike a set's child it needs no stage deploy on
its tags, and nothing tags it afterwards. It is refused with several merge requests, with
`merge_only` or `together`, and for a merge request that has already merged.

**Checkout:** its own, of the merge request's source branch (the pull request's head
branch on GitHub): the one git already has for it, which is the implement Run's worktree
for a release that Run started, or one cut from the branch. It is brought to the forge's
head before anything proves it, and first the host waits for every agent of this Run placed
there to stop working, up to its collection budget. A checkout behind it fast-forwards. A
clean checkout whose own head was published — origin carried it, or this Run recorded it —
is reset to the forge's head, and the move is logged. One holding commits origin never
carried parks `branch-force-pushed`, naming each: nothing is discarded silently. A
Collie-made worktree left dirty or ahead of origin gets one round asking the Run's own
agent to commit and push it, and parks `checkout-dirty-collie`, naming the files or
commits, if it is still not clean and pushed: that park rechecks until origin carries the
checkout's head, and then resumes by itself. A checkout Collie did not make parks
`checkout-dirty-human`, naming the same, and Collie never touches it.

**What happens:** one agent assesses, read only, whether the repository is a package or an
application, by renovate's own rule, and for an application names the stage deploy jobs of
its merge request pipelines and of its tag pipelines. An application whose pipelines of
neither kind deploy to stage fails here, before any wait, saying it has no stage deploy
Collie can prove. Before proving a head, Release routes a confirmed target conflict to its
existing fixer. The fixer merges the actual target into the source branch, preserves both
branches' work, and plain-pushes the repair. It never assumes the target is the default
branch. Collie first checks source-branch ownership and refuses a detached checkout,
another branch, uncommitted changes, or a head that cannot be safely adopted. Nothing is
reset or force-pushed. An unchanged remote head parks the Run. Four unsuccessful
repairs at one target SHA cause a `target-conflict` park. Collie rechecks the target
and resumes when it moves or the conflict clears. Each new target SHA has four rounds.
A retarget or a pushed repair requires fresh proof and Go. A bounded fresh read lets the forge catch up after a push. Hold and Stop still
prevent further repair work. Only the repaired remote head is proved with the Run's checks.
For a finished Task with an open, conflicting request, the host starts one `repair`
Run on the Task for the observed source head. It leaves drafts, forks, requests set
to merge themselves, Shared branches and busy, held or stopped work alone. A live
Release handles its own repairs. Both Runs reserve the request before checkout.
A competing start ends with the owning Run's name. If Stop leaves a fixer running,
the owner keeps the checkout until the host confirms the Run and its agents
have stopped. The idle repair ends after proof, leaving Release
available to the operator. It never merges the request, tags or deploys.
See [the conflict-repair decision](adr/draft-release-repairs-actionable-forge-blockers.md).
Collie then waits, at no token cost, reading the review every five minutes until the merge request is
approved, has no unanswered external comment, is green and mergeable at the proved head.
Changes requested keep it from being ready. While what it waits for comes by itself — CI
still running, a teammate's approval, review threads to be resolved — the Run is working,
not needing you: the card stays under Working and says "Waiting for CI and a teammate's
approval on `<mr>`.", with no notification and nothing in News, until the wait outlasts 2
hours (2 days for a person), when it parks. Waiting on an approval, the Task carries the
forge's approval wait: each rule still wanting approvals, its counts and who may give it,
where the forge says. Where the forge says the approval is yours to give, the Task is in
Needs you instead; where it says you may not, or cannot say (a GitHub code-owner team),
it stays under Working. Below GitLab Premium the forge does not name the approvers, but it
still says whether you may approve, and that alone decides Needs you. The wait is gone once the
forge reads approved. Terminal failed CI at the proved head goes to
the same agent's fixer, even when local Checks pass or none are configured. The finding
names the failed head, check or pipeline, and its forge URL when available. A failure the target branch's newest pipeline shares, test by test, is not the
fixer's. The Run parks with the cause `target-red`, naming the target branch, its
commit and its job. It spends no round on it and starts no Heal. Collie rechecks the
target and resumes the Run once that job passes there. The fixer then merges the
current target into the source branch and plain-pushes, outside the four rounds, and
Collie proves the new head. Proof fixes
and CI repairs share four rounds across proof and review reentry until readiness. A green
local Check or a success claim cannot clear remote failure or restart that allowance.
No remote progress parks early; continued failure after four repairs parks with the head
and pipeline. Resume reads current forge state without repeating completed repair work.
Collie proves the pushed head, including Checks left to CI, before a fresh release go.
Changes requested or a merge the forge refuses for another reason (a rebase, a draft)
still parks it as Needs you while it keeps reading. Approval alone, running or unknown CI,
and no pipeline retain their normal behavior. Confirmed target conflicts take priority
over proof and CI repair; fresh comments keep their existing handling.
A head that moves is fast-forwarded to and proved before anything
can be asked about it. A merge request someone else merges, or closes, ends the Run with
nothing tagged.

A CI failure discovered after a go invalidates that go. The existing claim cleanup and,
where needed, pre-merge stage rollback run before repair. Hold and Stop prevent further
fix or release work. Recovery after merge is unchanged.

**Review comments** are answered as they come. An **external** comment is a person's,
by anyone but the forge login Collie works as: a bot's comment, a system note and your
own comments start nothing, so to direct the Run you steer it rather than comment. Each
new external comment, or a reply in a thread after Collie's, starts a comment round,
`answer-<n>`: the agent checks each against the code, fixes what holds test first and
pushes with a plain push, and disputes what it judges wrong, with a reason. Collie then
replies to each comment on the forge, linking it: "Fixed in `<sha>`: …" once the merge
request's head carries that commit, or "Not changed: …" with the reason. A reply reads as
yours: nothing on the page names Collie. Its raw text ends with a hidden marker,
`<!-- collie:<run> -->`, by which Collie finds its own reply after a crash and chat tells you
which replies a Run posted. The host refuses a reply, note, review, issue or Slack share
that names Collie or its process (Public text, in `CONTEXT.md`), and says which phrase it
found; nothing is rewritten, and Collie's own repository takes any text. The host records every
reply on the Run, where `collie run show`, the drawer and Desktop's record list it, and a
reply that disputes a comment reaches the board and chat as News; nothing waits for you. It
never resolves a thread, and a restart never posts a reply twice. A comment a round left out,
or whose commit the head does not carry, goes to the next round, and a round that
answers none of its comments parks the Run, naming them. Comment rounds are not bounded:
they follow the reviewers.

**Sharing for approval** is off until you turn on `release.share_for_approval` and name a
Slack channel in `release.approval_channel` ([Your defaults](using.md#your-defaults)); the
Run reads both once, so a restart asks what it asked before. On, before each wait, it reads
the review once, and where the merge request waits on a teammate's approval it asks
**`share-for-approval`** (`share-for-approval-<n>` after the first), naming the merge
request and its head and saying to check it first. **Post for approval** reads the review
again, posts nothing where the merge request no longer waits on an approval, and otherwise
has the agent's `share` step post one message in that channel: the merge request's address,
linked by its title, and nothing else. Collie records the permalink, or why nothing was posted, such as an
agent with no Slack tool; a share that fails never fails the release, and is asked again at
the next head. **Wait for changes** posts nothing and is asked again only once the head
moves; a teammate who approves meanwhile takes the Run on to its go. Turned on with no
channel, the Run says so on its log and asks nothing.

**Checks** run on every head before it can be asked about, the one a round pushed
included, and a check Collie leaves to CI is waited on there. A check that already passed
on a head with the same bytes is relied on there rather than run again. A failure goes to a fix
round, `fix-<n>`, which fixes and pushes as implement's gate fixes do. A job that passed
only when retried, by this Run or before it, is read as implement reads one: a failed test
of the branch's own in its failed attempt's logs is a failure, never proof, and any other
retried pass is a Flake, which the log records as `unsettled:`, naming the tests its failed
attempts named. Four rounds in a
row that leave a check failing, or one that changes nothing, park the Run with why;
resuming it runs the checks again. Collie's own `check` is left to CI's `test` job, so a
Release of Collie is proved by that job at its head, never by a local `bun run check`.

Once ready, it asks **`go-<n>`**, naming the head, target branch and who approved it. Choose **Release** or
**Finish** for a package. For an application it offers **Stage the merge request** where
the assessment named a stage deploy of its merge request pipelines, **Merge, tag and stage**
where it named one of its tag pipelines, and **Finish**, and says what each does. Anyone
may answer, from any door, and the answer is recorded with who gave it. A Release Run a
human's own **Release** started — their answer to implement's **What next?**, or their
taking a Run's **Release** offer, from the board, Desktop, a terminal or chat in their own
words — asks no `go-<n>` while the head and target match the Run's first reading and nobody
who had approved it then has withdrawn: that **Release** is the go, its first option is
taken, and its log says `go <n>: the human's Release at <head> is the go, so nobody was
asked`. A retarget, a moved head or a withdrawn approval asks as above, and every wait before it stays
([ADR-draft-a-humans-release-is-the-go-for-its-head](adr/draft-a-humans-release-is-the-go-for-its-head.md)).
**Finish** ends the Run with the merge request left open. Any other answer claims, in Helle, every project the
release deploys under, one at a time in a fixed order and each waited for — before it waits
for one it does not hold, whether it lost it, or is resumed or tried again, it gives back
the later ones it holds or is queued for, and takes them again in order — asking first to
take over any that were already the operator's — so two releases never each hold what the
other waits for: the repository's own Helle project alone, where Helle has one by its name
in whatever group Helle files it; otherwise each project of the repository's group that an
application the assessment named, or a deploy job's name (`stage:spilnu`), names, by the
project's slug or one of its Helle shorthands, ignoring case — a monorepo, which is no
project of its own, needs several. A name two projects answer to is not guessed
between: it is unsettled, naming both. A repository's `.collie/helle.json`,
`{"projects": [...]}`, names them instead, by slug or shorthand, and `[]` declares none.
A repository with no Helle project — none of its own, and none an application or a deploy
job names — has nothing to claim: the release goes on without asking, and says so once on
its log. Where a claim that might exist cannot be settled — an application with no project,
an ambiguous match, Helle refusing — nothing is merged or tagged: it asks
**`go-<n>.claim.unclaimed`**, saying why, with **Try again**, **Release without a Helle
claim**, recorded once on its log as the human's say, and **Finish**. Either of the last two first gives back what it did take; a claim
Helle will not take back parks the Run, naming it, until a resume gives it back. A Run gives
back only what is still in its record, and a project you claim through Desktop's
`collie_helle` leaves every Run's record
([the Flock chat](using.md#the-flock-chat)); one claimed in Slack does not. Holding
them, it reads the review again, as
the claims may have waited. A pipeline still running at the go's head is waited out, as the
wait before the go waits, and a Hold or Stop ends that wait. The go no longer holds where the
head or target changed, a comment is unanswered, the pipeline failed, changes are requested, the forge
refuses the merge, or the merge request was merged or closed: the claim is given back, and
the Run says why on its log and waits for a fresh go. Where it holds, Collie merges at exactly the head the go named — never an admin
merge, never auto-merge. Collie records the approved branch with the head before
submitting the merge. A merge into another branch cannot authorize a tag, even
if GitHub's queue or Collie's own login merged the same head. A head that moved before the merge gives the claim back and goes
back to waiting. A merge the forge refuses is read once more at that head: where it is no
longer ready, as when another merge left it in conflict with its target branch, the claim is
given back, the Run says why on its log and goes back to waiting. A confirmed target
conflict returns to repair and proof, then asks a fresh go naming the repaired head.
The earlier go authorizes neither merging nor tagging that head. A merge the forge answers
with an error a retry can clear — a server error, a network failure or timeout, a rate
limit, GitHub's "Base branch was modified", or GitLab's "Branch cannot be merged" — is tried
again at the same head within the same go, 10 seconds apart, while the merge request still
reads ready, up to three attempts in all. Where it still cannot merge, or the merge request
cannot be read, the Run keeps its claim and parks `forge-unavailable`, naming the head and the
forge's last reason; once the forge answers again it resumes and merges that head, with no new
go and no new Run. A refusal while the forge still says it is ready fails the Run,
except when Collie's own merge queue rejects the integration. Then Release parks
with the queue's reason. Push the correction and resume for fresh proof and a new Go.
If a retarget invalidates a Go after staging, Collie rolls stage back before
releasing the claim. The
agent then tags by the repository's own conventions, and Collie reads
the tag back on origin, carrying the merged commit, with its pipeline finished and
succeeded by the forge's word: the pipeline the agent named, or the newest the forge shows
the tag started, and only one the forge shows ran for that tag and its commit in this
repository. A job waiting to be started by hand has not finished.
A merge request set to merge itself once green is refused at the start: it is already on
its way.

**An application** is tagged without a release on the forge, and the agent plays and
watches the tag pipeline's stage deploy and the repository's own stage checks
(`e2e-stage`, smoke or the like), until the only jobs left are production jobs waiting
for somebody to start them: a manual job on GitLab, which blocks the pipeline, or a job
waiting on its environment's approval on GitHub. Collie then reads from the forge that
the tag carries the merged commit, that stage's newest successful deployment carries it
(this tag path still reads stage's newest deployment across the project, not each
environment),
that each named stage job passed, that every other job passed and none is still running or
waiting to run, and that at least
one production job waits to be started by hand. The pipeline's own state is not read: it
cannot succeed before production runs. Where a stage job failed, or stage does not carry
the merge, the agent rolls stage back to the newest release production carries; once the
forge shows stage there, the claim is given back and the Run fails saying stage failed
after the merge, nothing went to production, and the merge stands, so the fix is a new
merge request. A rollback the forge cannot show, or any other failed proof, fails the Run
and keeps the claim.

**Staging the merge request** tests it before anything is merged. The Run claims the
repository and its `stage` step deploys the merge request's own pipeline at the go's head
to stage, then runs the repository's stage checks there. Collie reads each stage job back
on the merge request's head pipeline: every one passed and the head is still the go's. It
then reads stage one environment at a time, as a monorepo deploys one stage environment per
application: at least one staging environment has a deployment of the commit that pipeline
ran on (its merge commit, for a merged-results pipeline), and the newest successful
deployment of every such environment carries the head. A stage environment the pipeline
never deployed to is not read. Where any of that does not hold, the failure names each
environment that does not carry the head, and the `unstage` step rolls stage back to the
newest release production carries; the rollback is read in exactly the environments the
head reached, each of which must no longer carry the head and must carry production's
newest. Once the forge shows that, the claim is given back, the failure is the finding of a fix round,
and the Run goes back to the wait, so go 1 is asked again on the fixed head. A head that
moved instead goes back to the wait with no fix round.

Then, with the claim held while you test, it asks **`production`**: **Send to production**,
**Leave production to me** or **Finish**, naming the merge request, its head and the stage
jobs at their addresses. Nothing is merged yet, so **Send to production** and **Leave
production to me** read again that go 1 still holds at that head, waiting out a pipeline
still running there as go 1's own reading does, and that stage still carries it. Where
either does not, nothing is merged, stage is rolled back and the claim
given back, and the Run says why and goes back to the wait: a comment that arrived while
you tested is answered in its round there. Where both hold, Collie merges at that head, the
agent tags (where the tag's pipeline deploys stage too, it plays and checks those jobs as
**Merge, tag and stage** does) and Collie proves the tag ready for production. **Send to
production** then plays production with no further question, and **Leave production to
me** plays nothing; either waits until the forge shows production carries the merge.
**Finish** merges nothing, rolls stage back and ends with the merge request left open.
Every rollback after staging the merge request is read in the stage environments the head
reached; one that leaves any of them on the head, or off production's newest, fails
the Run naming that environment and keeps the claim, so **Release again** takes it over.

Choose **Stage the merge request** where you want to test the change on stage before it is
on the default branch; choose **Merge, tag and stage** where reviewing it was enough and
stage only has to check the release.

After **Merge, tag and stage**, it asks **`production`**: **Send to production** or **Leave production to me**,
naming the tag, saying stage carries it, and naming each production job with its address.
You verify stage before you answer. It holds for that tag and those jobs: the head go 1
was given for is merged, so it never goes back to the review wait. **Send to production**
reads the tag and its jobs again first: nothing is played where production already
carries the merge or somebody already started the job, and nothing at all where the tag
moved or a job is gone or failed, which fails the Run with the claim kept. The jobs still
waiting go to the agent's `production` step, cleared for exactly those. Either answer then
waits, at no token cost, until the forge shows production carries the merge, whoever
played it; the card names the production jobs meanwhile, and a Hold or Stop suspends it.
After **Send to production** the jobs are playing and the wait is under Working; after
**Leave production to me** they are yours to play, and the Run is in Needs you until
production carries the merge.

**Ends:** with `<mr> merged at <sha>, released as <tag>` and the claim given back, for an
application `… released as <tag>, in production`, with `<mr> was left open, and stage rolled
back` after staging the merge request, or with what stopped it. A rollback the forge cannot
show fails the Run and keeps the claim. A failed Run offers **Release again**: before the merge it is a fresh
release. After the merge the new Run takes over only if the forge confirms the failed
Run's recorded commit and target branch. An older record missing the branch cannot
authorize a tag. The new Run asks to adopt the claim the failed Run kept. For an application it
finishes the tag that already carries the merge, stage included, and asks `production`
afresh; where production already carries the merge it asks nothing and ends. A Run whose
checkout was refused offers **Release again** only where another would get past its
checkout, as [Stage again](#stage) does.

**Its [Flow](../CONTEXT.md)** forecasts **Checkout**, **Assess**, **Prove the head**, **Review wait**,
**Merge go**, **Helle claim** and **Merge**, then for an application **Stage**, **Production
go** and **Production**. A checkout Collie cannot give fails the Run on **Checkout**, with
why. Once the assessment finds a package, the path ends at **Tag** instead. A comment round, staging the merge request and, with sharing on, **Share for
approval** and **Share** are drawn off the path, and the fix
rounds belong to the Step that proved the head they fix. Proved checks that still fail park
the Run with that Step failed, and a resume runs them again.

Module: [`workflows/release.workflow.ts`](../workflows/release.workflow.ts), with its
content in [`workflows/release.gitlab.md`](../workflows/release.gitlab.md) and
[`workflows/release.github.md`](../workflows/release.github.md). Why it is shaped this way:
[ADR-draft-a-merge-request-is-released-on-a-humans-go](adr/draft-a-merge-request-is-released-on-a-humans-go.md),
and for sharing it:
[ADR-draft-a-release-shares-its-merge-request-on-a-humans-say](adr/draft-a-release-shares-its-merge-request-on-a-humans-say.md).

## `stage`

**For:** one open merge request's head put on stage for you to test, unmerged, and nothing
more. It asks for no approval, answered or resolved comments, passed pipeline,
mergeability or go, and runs none of the Run's checks: it changes nothing, and what it
deploys is what the forge's own pipeline built. It never merges, tags, pushes, posts or
plays a production job. A merge request you want released after testing is `release`'s
**Stage the merge request**; one you only want to test is this.

**Inputs:** `mr`, the merge request or pull request, as `release` takes it, a set included.
A Stage Run on a merge request joins that merge request's Task; one on a set joins the Task
of its first.

**On a shared branch:** a merge request that targets one of a Project's shared branches is
refused as `release` refuses it, before any claim or staging, and Implement does not offer
**Stage** on it, as a follow-up or at **What next?**: the shared branch is staged from its final merge request.

**A set:** a set named as `release` takes one starts a Stage Run per merge request, as
children of this one, all at once and with no Go: each claims its own Helle projects, so two
that stage under one project wait on each other's claim as any two Stage Runs do. The Run
ends saying how many staged and how many failed, naming each, and fails where one failed. A
failed child offers **Stage again** with its one merge request.

**Checkout:** the merge request's source branch, brought to the forge's head as `release`'s
is: fast-forwarded when behind, reset to it when the checkout is clean and its own head was
published, and parked as `branch-force-pushed` when it holds commits origin never carried,
as `checkout-dirty-collie` or `checkout-dirty-human` when it is dirty or ahead of origin.
A refusal parks the Run with why.

**What happens:** it reads the merge request once: a merged one fails, saying its stage is
its release's, and a closed one fails. One agent assesses, read only and by release's own
rule, whether the repository is a package or an application, and names the stage deploy
jobs of its merge request pipelines: a package fails, and so does an application with
none. Collie fast-forwards the checkout to the head, and reads in Helle who holds each
project the stage deploys under, found as a Release Run finds them, by slug or Helle
shorthand, joining no queue. Each application needs the repository's own project where it
has one, and otherwise its own; with a `.collie/helle.json`, every application needs every
project it declares. Where every
project is free or already the operator's, it claims them all, as a Release Run does: in
Helle's order, asking first to take over any already the operator's. Where someone else holds
or queues for some of them, it asks **`claims-1`**, naming each such project and who has it:

- **Wait for all** queues for every project in Helle's order, at no token cost, and stages
  everything once all are handed over.
- **Stage what is free** takes only the free projects, waiting for none, and stages only the
  applications whose projects it holds: only their stage jobs are played, read back and
  rolled back. An application it left is never played, retried or rolled back, so a
  teammate's stage of it stays as it was. A project someone takes between the read and the
  take is given back and left off too. It is offered only where it would stage something: a
  stage job that names no application belongs to every one, and a declared set is all or
  nothing.
- **Finish** ends the Run, claiming and staging nothing.

A repository with no Helle project has nothing to claim: it stages without asking, and says
so once on its log. Where a claim that might exist cannot be settled — an application with
no project, an ambiguous match, Helle refusing — it asks **`claim.unclaimed`** with **Try
again**, **Stage without a Helle claim**, recorded once on its log as the human's say, and
**Finish**, which stages nothing.

Holding them, it reads the head again and fast-forwards to it, as the claims may have
waited, and the agent's `stage` step plays, retries and watches those jobs of the merge
request's pipeline, and the stage checks after them. Collie reads stage back from the
forge, one environment at a time, as `release` does: each stage job passed on the head's
pipeline, and every stage environment those jobs deployed to carries the head. Other jobs'
deployments of the same commit are left untouched. Where the head moved first, that head
is staged in its turn, keeping the earlier head's environments in the rollback proof.
On GitLab, a deployment at a different commit counts for an earlier head only when its
job's pipeline ran at that deployment's commit on this merge request's merged-results
ref and the head is a parent of that commit. An ordinary descendant does not count.
Then it asks **`staged-<n>`**, in Needs you, naming
the merge request, the head, each stage job at its address, each application left off with
who holds its projects, and the claims it holds:

- **Done** rolls stage back, proves it off in each environment the head reached, and gives
  the claims back.
- **Stage again** stages the merge request's head as it is then, keeping the claims, and
  asks again. Under **Stage what is free** it also takes, free-only, any left-off project
  that is free by then, and stages that application too.
- **Leave it on stage** gives the claims back and leaves stage as it is.

If refreshing claims for **Stage again** fails, the existing claims stay held. **Finish**
rolls stage back before giving them back; continuing without the refresh stages only the
applications the Run already holds.

If Helle refuses a give-back, the Run parks with the names of the claims still held.
Resuming retries the give-back before the Run can end.

**The stage link:** each environment Collie reads carrying the head is kept on the Run as a
link Artefact with the role `stage`, titled with the environment's name, at the address the
forge gives it: a GitLab environment's external URL, or the `environment_url` of a GitHub
deployment's newest status. An environment with neither is linked with no address. Staging
it again updates that link rather than adding one, even back to an address it had before.
The link stays on the Run after a rollback. A Release Run leaves none.

**Ends:** with `<mr> was staged at <head> for testing; stage is rolled back`, or `stage
carries <mr> at <head>, unmerged`. A stage that fails is rolled back and proved off, its
claims are given back, and the Run fails with `stage of <mr> at <head> failed: <why>; stage
is back on what production carries`. A rollback the forge cannot show fails the Run and
keeps the claims, including where the environments a stage attempt reached could not be
discovered. A failed Run offers **Stage again** of the same merge request. Where its
checkout was refused, the card asks the checkout's resolution again, cutting nothing, each
time it lists the offer and when it is picked. While another attempt would be refused,
**Stage again** is listed as unavailable with the refusal, naming each path's occupant, and
once one is freed it is offered again. Every follow-up that starts a Run's own workflow
again is decided this way after a refused reviewed checkout, so Release's
**Release again** is too.

**Its [Flow](../CONTEXT.md)** forecasts **Checkout**, **Assess**, **Helle claim**, **Stage**,
**Test on stage** and **Roll stage back**. A Stage that `implement`'s **What next?** started
works in that Run's checkout while implement is blocked on it alone, and the checkout is clean, at the merge request's
head as the remote has it now and has no working agent. Otherwise it gets one of its own, and its log says which and why.
Release never takes implement's checkout: it commits and pushes to the merge request's branch, which that checkout is not on. A checkout Collie cannot give fails the Run on
**Checkout**, with why. Stage and Test on stage have a run per staging, a moved head
adding one to Stage alone. Leave it on stage ends with Roll stage back not run.

Module: [`workflows/stage.workflow.ts`](../workflows/stage.workflow.ts), with its content in
[`workflows/stage.gitlab.md`](../workflows/stage.gitlab.md) and
[`workflows/stage.github.md`](../workflows/stage.github.md); the claims and the staging are
[`workflows/staging.ts`](../workflows/staging.ts), shared with `release`. Why:
[ADR-draft-an-open-merge-request-is-staged-by-a-run-of-its-own](adr/draft-an-open-merge-request-is-staged-by-a-run-of-its-own.md).

## `shared-branch`

**For:** a Project's [shared branch](using.md#a-projects-shared-branches) kept current with
the default branch, and, when its work is ready, its final merge request onto the default
branch. It never merges, releases or stages.

**Inputs:** `shared`, the shared branch, and `final`, `true` to also open the final merge
request. The input is `shared` because `branch` is the host's own option.

**Checkout:** the shared branch itself, at origin's head, never a branch of its own: every
`shared-branch` Run on one shared branch is placed there, so together they are one Task. A
shared branch origin does not have is refused before the Run is placed.

**What happens:** Collie fetches the shared branch and merges the default branch into it with
a merge commit, so the shared branch's history is kept and nothing is rebased. A conflict goes
to the builder, who finishes the merge and commits it; Collie checks that the merge is
finished and still carries the default branch's head. The Run's Checks run on the result, and
any that fails ends the Run with nothing pushed. Collie then pushes the shared branch without
force. A push origin refuses, such as a protected branch, parks the Run for you with what the
forge said; resume it once that is repaired. If origin's shared branch moved while the Run
merged to a head the merge does not carry, as when a Task's merge request merged into it, the
park says so as well: resuming would push the same merge again, so stop the Run and start
`shared-branch` again to merge onto the new head. A shared branch already current pushes
nothing.

**With `final`:** it opens the shared branch's merge request onto the default branch, or finds
the one already open and opens no other. The Task then offers **Release**, **Merge** and
**Stage** on it, as `implement` does, and is not Landed while it is open. `collie project
shared-branches` names, for each shared branch, every Task merging into it with its merge
request's state, this Task and its merge request, and whether it is ready: every Task merged
in and nothing behind the default branch. A Task merges into it when its `onto` or its merge
request's target names the branch in the Project's repository, whichever Project the Task is
in, and a Task from another repository on a branch of that name does not. This Task is found
the same way, so every Project sharing the branch in that repository reads it. A Run started
with no Task, or as the first Run of a Task queued with no Project, on a shared branch or with
`onto` naming one, files its Task in the Project whose repository it runs in and that shares
the branch, so a Task with no merge request yet counts there too.

## `revert-merge`

**For:** opening a merge request that reverts a merged merge request on its target branch,
in the Task the merge request belongs to. It never pushes to or rewrites the target branch,
never force-pushes and never merges.

**Inputs:** `mr`, the merged merge request to revert. It refuses at its start, before any
branch is made, when the forge does not read the merge request merged, or when it was merged
without a single commit to revert — a rebase merge of several commits. Its branch is cut from
the merge request's target branch as the forge reads it.

**What happens:** Collie reverts the forge's merge sha on that branch: `-m 1` for a merge
commit and plain for a squash commit. A conflict goes to its builder, who resolves it and
commits the revert. The Run's Checks run on the result, and any that fails ends the Run with
nothing pushed. Collie then pushes the revert branch without force and opens **Revert <ref>:
<title>** onto the target branch, naming the merge request and the reverted sha in its body.
It never pushes to the target branch and never force-pushes.

**Afterwards:** a succeeded Run has its revert merge request and offers **Merge**, **Follow
up** and **Finish** as `implement` does; on a shared branch's merge request it asks **Merge**
or **Finish**, and Release and Stage are refused for a shared-branch target.

**Reverted:** once that merge request merges, the Task's `target.reverted` names it, so the
Task reads as reverted on the branch.

Module: [`workflows/revert-merge.workflow.ts`](../workflows/revert-merge.workflow.ts), with
its builder content in [`workflows/revert-merge.md`](../workflows/revert-merge.md).

## `architecture`

**For:** looking at what a project already has and improving the parts whose cost you can
name.

**Inputs:** `goal` (what you are asking about), required. It works on the repo the run is
rooted at, and the architect is told the goal so it knows where to look.

**What happens:** an architect rates every candidate by the deletion test, applies the
strong ones only, and writes a report and plan into the run directory. Everything else is
deferred with a reason rather than half-applied, and those deferred candidates are published
as selectable findings with stable Run-scoped IDs and the architect's report reference
(applied candidates and incidental blocking Output stay separate; an empty deferred list
adds no findings).

**Two ways to take work forward:**

- **Menu — Implement now / Stop here:** **Implement now** chains `implement` on
  Architecture's own `plan/` directory (`${run.dir}/plan`), naming the branch after the
  `slug` the architect put in its Output (`architecture`'s goal is a question rather than a
  name for the work, so without it every architecture run in a repo would be handed the same
  branch; see [how the branch is chosen](cli.md#start-a-run)). **Stop here** finishes with
  the report.
- **Deferred candidates (once finished):** when deferred candidates remain open after the
  Architecture Run finishes, Collie offers **Implement selected** (`many`, scoped to the
  chosen findings rather than Architecture's `plan/`), **Investigate further** (`one`), and
  **Plan this** (`one`) across the Desktop Findings pane, CLI and chat. Taking or dismissing
  the final deferred candidate releases the findings-based hold when no independent
  obligation remains.

Its Flow forecasts Architecture, which produces the plan, and What next. Implement now
starts a separate row in the same Task.

Module: [`workflows/architecture.workflow.ts`](../workflows/architecture.workflow.ts), with
its prompts in [`workflows/architecture.md`](../workflows/architecture.md).

## `general`

**For:** one ad-hoc task that is none of the others — upgrade an install, find out why a
job failed, bump one version and commit it. Not planning, not building a change to a merge
request, not reviewing, renovating or an architecture survey: a change that should land as
a merge request is `implement`'s.

**Inputs:** `goal`, the task in your words.

**Checkout:** none of its own. It works in place, in the checkout the run was started for;
started from the Home, it works at the Projects root and its agent finds the repository the
task is about. No branch is cut, so a run that changed no repository has nothing to file
and lands in Finished by itself
([ADR-0056](adr/0056-ad-hoc-work-is-a-general-run-in-place.md)).

**What happens:** one agent does the task. It can ask you in its pane where a decision
changes the result, and it does not push, open a merge request, merge, deploy to production
or do anything irreversible unless the task or your own message in its session says so.
Where it changed code and nothing names the run's checks, it names them with
`collie run intent verification` — with `--cwd` naming the repository, at the Projects
root — and Collie runs the named checks there when the run ends.

For a speed comparison, the agent takes a Measurement. It writes the benchmark plan in
the Run's `handoffs/<slug>.benchmark.json`, calibrates the base against itself with
`collie measure --pass calibration`, then measures the candidate with `--pass final`.
It reports the host's verdicts and Measurement id; see [`collie measure`](cli.md#measure).

**Ends:** when the agent writes its Output. Its `summary` is the run's result and what the
card says, as `Completed. It reported: “…”` — its status, then its claim, shown as one. A `failed` reason, for work that went wrong, fails the run with that reason, and wins where
`blocked` is set too.

A `blocked` reason is a decision, approval or action only a person can give, and the run
asks it as a Choice, `blocked` and then `blocked-2`, `blocked-3`, … per round, with the
blocker as its prompt. Tell the generalist your decision through the Steering entry or any
message to it; the Choice is asked again once it has acted on it. **Resume**, recommended,
sends the same generalist back as `task-2`, `task-3`, …, told its blocker and that what you
said since is your decision, and its new Output ends or asks again as above. **Finish** ends
the run complete, its result the summary followed by `Left undone:` and the blocker. The
agent takes steering after the run has ended.

Its Flow forecasts one Step, Task, containing every round of the generalist's work.

Module: [`workflows/general.workflow.ts`](../workflows/general.workflow.ts), with its
prompt in [`workflows/general.md`](../workflows/general.md).

## What a shipped step is cleared for

A step that pushes, merges, tags or plays a job says so in its agent's own turn, as its
Clearance ([`docs/sdk.md`](sdk.md#having-an-agent-do-the-work)), in the forge's own noun.
Each names only what that step's content tells the agent to do:

- **`implement`'s `mr`**: pushing the checkout's branch to origin (its web address) and
  opening or updating its merge request there. Not merging: it merges only when a message
  of its own asks it to.
- **`review`'s fix step**: pushing new commits to the reviewed branch on origin with a
  plain push.
- **`renovate`'s `stage`**: playing, retrying and watching the stage deploy, e2e-stage and
  smoke jobs of the repository's pipelines, and rolling stage back to the newest tag whose
  production deploy succeeded — never a production job.
- **`renovate`'s `merge`**: approving the reviewed head of, and merging, Renovate's own merge
  requests; merging the Run's batch merge request once a teammate has approved it; using
  the forge's own commands as the content names them.
- **`renovate`'s `release`**: pushing an annotated version tag of the default branch,
  creating its release where the repository is a package, and watching the tag's
  pipeline — never playing a production deploy job.
- **`release`'s `answer`** and **`fix`**: committing to the merge request's source branch
  and pushing it with a plain push, never a force push. `answer` is told too that it
  never posts on the forge or resolves a thread: Collie replies.
- **`release`'s `tag`**: a release commit to the repository's default branch where it makes
  one, pushing an annotated version tag, creating its release where the package publishes
  from its tags, and watching the tag's pipeline — never playing a production job. The
  merge is Collie's, on the human's go, and clears nothing. For an application it is
  cleared instead for the release commit, pushing the annotated tag with no release on the
  forge, playing, retrying and watching the stage deploy and stage check jobs of the tag's
  pipeline, rolling stage back to the newest release production carries, and watching the
  pipeline until only production jobs waiting to be started are left — never a production
  job. After the merge request was staged, and where the tag's pipeline deploys no stage,
  it is cleared for the release commit, pushing the annotated tag with no release on the
  forge, and watching the tag's pipeline — never a production job.
- **`release`'s `stage`**: playing, retrying and watching the stage deploy job and stage
  check jobs (e2e-stage, smoke or the like) of the merge request's pipeline, and rolling
  stage back to the newest release production carries — never a production job.
- **`release`'s `rollback`** and **`unstage`**: rolling stage back to the newest release
  production carries, never a production job.
- **`release`'s `production`**: playing exactly the production jobs the go named, at their
  addresses, and no other job.
- **`release`'s `share`**: posting one Slack message in the approval channel, the merge
  request linked by its title, and nothing else.
- **`stage`'s `stage`**: playing, retrying and watching the stage deploy jobs the assessment
  named, by name, and the stage check jobs that follow them in the merge request's pipeline,
  and rolling back only the stage environments those jobs deploy to — never a production
  job.
- **`stage`'s `unstage`**: rolling back only the stage environments those jobs deployed to,
  to the newest release production carries, never a production job.

Every other shipped step clears nothing.

## How they chain

- `plan` → `implement`, with the plan directory forwarded as the work source, and
  `then=finish` where the plan was started with `then=implement`.
- `architecture` → `implement`, the same way.
- `implement` imports the pass `review` runs (`workflows/reviewing.ts`), so the review a
  build gets is the review you would run standalone. It is an import, not a lookup:
  overriding `review` in your layer leaves `implement`'s review as it was, and a fork of
  `implement` imports the pass it wants.
- `implement` imports its delivery the same way (`workflows/delivering.ts`): the gate and
  its fixes, the merge request, and CI's proof of the checks left to it, with CI's fixes.
  It takes the outcome kind, the prompts and the merge request's Output from the workflow
  that calls it, and a step to run after a gate or CI fix moves the tree; `implement`
  passes none.
- `plan` → `architecture`, for a plan whose tickets need architectural decisions, started
  with the plan's own goal. It is a Choice a human takes, not a pass every build makes.
- `review` → `implement`, from **Fix findings in a full implement run**. See
  [Hand-offs](using.md#hand-offs-between-runs).
- `general` chains into nothing.
- `release` chains into nothing; a failed one offers **Release again** of the same merge
  request.
- `stage` chains into nothing; a failed one offers **Stage again** of the same merge request.
- `self-improve` → `plan` with `then=implement`, once per Improvement, each its own card.
- `implement` → `release`, on its merge request, from **Release** at its end, `then=release`,
  or the **Release** offer on a succeeded Run's card.
- `implement` → `stage`, on its merge request, from **Stage** at its end or the **Stage**
  offer on a succeeded Run's card. A Stage child returns to **What next?** however it ended.

A chained run is a child of the one that started it, its input decoded against the child's
own schema before it is admitted. It has a card of its own, the parent waits for it, and
stopping the parent reaches it. The parent's Workflow decides whether to end with the
child's result or ask what next again.

## `investigate`

**For:** reproducing a problem or gathering evidence on the Machine that can observe it.

**Input:** `goal`. Name the checkout with the host's `workspace` launch option and,
optionally, the branch with `branch`. A remote start can name the repository by URL or
`owner/name`; push the named branch first.

**What happens:** one investigator works in the Run's own checkout and returns
`{ summary, findings: [{ what, evidence }] }`. It changes only what the goal asks,
has no proof gate and offers **Implement selected** (`many`), **Investigate further** (`one`)
and **Plan this** (`one`) when observations remain. Each observation retains its evidence, a
stable Run-scoped ID and the report reference when supplied. One invocation starts one child
Run and marks the chosen finding(s) as taken. The host reports
the result to the agent that started it, then closes the investigator and its Task
workspace unless another Run or a human pane needs it (`closes: "reported"`).

For a speed comparison, the investigator takes a Measurement. It writes the benchmark
plan in the Run's `handoffs/<slug>.benchmark.json`, calibrates the base against itself
with `collie measure --pass calibration`, then measures the candidate with `--pass final`.
It reports the host's verdicts and Measurement id; see [`collie measure`](cli.md#measure).

Its Flow forecasts one Step, Investigate, which produces evidence.

Module: [`workflows/investigate.workflow.ts`](../workflows/investigate.workflow.ts),
with its prompt in [`workflows/investigate.md`](../workflows/investigate.md).

## `self-improve`

**For:** filing, and starting to fix, what a day of Runs shows is wrong with a project:
what its agents kept tripping over, what its checks and instructions missed. Usually run
daily from a Schedule.

**Inputs:** `runs`, which nothing infers: `checkout` reads the Runs of the project it runs
in, and `machine` reads every Run on its Machine and also files Collie's own `defect`s.
`improvements`, a whole number, bounds how many fixes it starts; `0` files without
building.

**What happens:** it works in a worktree of its own, detached at `origin`'s default branch
as just fetched, never in the checkout it was started in, which other Runs share; the
cleanup sweep removes it once the Run has ended. It reads the 24 hours of Runs before it
started. A `retrospective`
agent triages their records with the installed `retro` skill, and each finding that
recurs is filed on the forge of the checkout it runs in, or commented on the open issue it
matches. Each finding cites a record that shows it, a journal line, a verification, a
transcript or an issue, and never a Run's goal, summary or Output read back. Up to
`improvements` groups of newly filed issues start as `plan` Runs that build
themselves. Nobody is asked anything, and nothing is merged. It also states the
questions asked per landed merge request and the share of implement Runs that reached a
merge request without failing, and files, with `runs=machine`, each question answered the
same nine times in ten over ten answers. See [Self-improve](using.md#self-improve).

**Ends:** once its Improvements have, with `summary.md` in its Run directory.

Its Flow forecasts Retrospective window, Retro, Triage, Filing and Improvements. The
window is read from the requested scope without a question. Improvements has one run per
named improvement, each starting a plan in its own Task.

Module: [`workflows/self-improve.workflow.ts`](../workflows/self-improve.workflow.ts),
with its prompt in [`workflows/self-improve.md`](../workflows/self-improve.md).

## `tune-up`

**For:** making a repository measurably faster without giving up behaviour, proved by the
host's Measurements and never by an agent's own timings
([ADR-draft-a-performance-gain-is-proved-by-the-hosts-measurement](adr/draft-a-performance-gain-is-proved-by-the-hosts-measurement.md)).
It proves the fixed `performance` outcome, which no other workflow can be asked for.

**Inputs**, each optional:

| Input        | Default                       | What it is                                                                                    |
| ------------ | ----------------------------- | --------------------------------------------------------------------------------------------- |
| `repository` | the checkout it is started in | The checkout to tune. See below.                                                              |
| `focus`      | empty, the whole              | A journey, endpoint or page to spend the Cycles on.                                           |
| `cycles`     | `5`                           | How many Cycles at most, a whole number from 1 to 20. A reverted Cycle counts.                |
| `threshold`  | `5`                           | The smallest gain, in percent, that counts, unless the plan gives the primary its own.        |
| `tolerance`  | `2`                           | How far, in percent, a guardrail may worsen and still hold, unless the plan gives it its own. |
| `samples`    | `10`                          | Samples per side of each Measurement, at least 2.                                             |
| `wall_time`  | none                          | A duration, such as `2 hours`, after which no new Cycle starts.                               |
| `external`   | `ask`                         | `ask` puts each external finding to you, `report` only writes them, `off` collects none.      |
| `from`       | none                          | An earlier tune-up Run to carry the findings and benchmark plan of. See below.                |

A `cycles` of 0, 21 or 2.5, or a `wall_time` that is not a duration, is refused at the
start, before any Run exists. The Run works on
a branch of its own, in a worktree of the checkout it is started in, and never clones. From
Home, a repository URL or path places it in the local checkout it names. From the CLI or
another Run's agent, start it in the checkout you want tuned: a `repository` naming any
other checkout, or a URL, is refused at the start.

With `from` naming an earlier tune-up Run, the Run does not discover again. It carries that
Run's Discover Output and its latest benchmark plan, the last repair's where it made one and
otherwise Harness's, and says so in its log. No Discover or Harness agent runs. It
cherry-picks onto its own branch the harness commits it lacks, by the rule the base tree
uses: those after the longest run of them whose files the branch already holds as they left
them, so the branch is where Harness would have left it, and a Cycle's base holding these
copies is measured as it is. A harness that an earlier Cleanup took off is put back, though its commits are in the
branch's history. A commit that does not apply fails
the Run, naming it. A Run started this way can itself be named by a later `from`. A `from`
with no Discover or Harness Output fails the Run, naming the files it looked for.

**What happens:**

1. **Discover.** A `tuner` agent reads the stack, loads the installed skills that fit it,
   and writes down the journeys that matter with their objectives. It records each
   telemetry source it tried as used, with release, window, sample and a sanitised link, or
   unavailable, with why. It records the documentation and prior work it read, each with
   the opportunity it raised, lowered or ruled out, or what it searched where it found
   nothing. It ranks the opportunities, each marked measured, telemetry or hypothesis and
   citing what it rests on. An Output with no research, or an opportunity citing nothing,
   is refused and repaired. Each telemetry source and research link is written to the
   Run's log.
2. **Harness.** The tuner commits a benchmark harness on commits of its own, touching only
   the harness paths it declares, and writes the benchmark plan: journeys, cases, commands,
   prepare, metrics with direction and role, warmup, and for a metric this Machine may be
   too noisy to prove, a low-variance counter of the same work. A metric may carry limits
   of its own, each with the `why` it rests on: a `threshold` or `tolerance`, an `absolute`
   slack in its own units for a value near zero, or `exact` for a deterministic count such
   as a correctness check's mismatches (see [`collie measure`](cli.md#measure)). It may ask
   for more `samples` than the Run's. A positive `limit` bounds all commands in one sample
   and each tree's prepare, in seconds; it defaults to 600. The Run's `wall_time` still
   governs when a new Cycle may start. The Run's `samples`, `threshold` and `tolerance`
   complete it. The plan is recorded before anything is measured by it, and a later change
   is a new plan with its reason.
3. **Calibrate.** The host measures the base, the merge base with the harness commits on
   it, against the Run's own checkout, which holds nothing else yet. The calibration is one
   of three:
   - **calibrated**: the primary shows no change against itself and every guardrail holds;
   - **harness broken**: the host refused the Measurement, a prepare or sample failed or timed out, a metric went unread, or
     an `exact` metric is not the same number on every sample of identical trees;
   - **proof unavailable**: the primary is `inconclusive` or differs from itself, or a
     guardrail is not held. Each metric is named with its interval and how far it reaches
     past its limit.

   Where proof is unavailable and the plan declared a counter for every metric lost, the
   Run switches to the counters, records the switch as a new plan and calibrates again.

4. **Repair**, at most twice. Otherwise the tuner is shown the class, each metric's
   interval against itself and the plan, and repairs the harness, in new commits on the
   harness paths, or the plan: more samples, a steadier window, a counter, or limits of a
   metric's own with their `why`. Its answer is recorded as a new plan with its reason and
   calibrated again. After a verdict, a repair that leaves the plan as it was is not calibrated again: one
   that only rewords a `why`, or declares limits a metric already had from the plan, leaves
   it as it was. Once the repairs are spent, a broken harness **parks at Calibrate**, naming
   the tree and reason. Resume grants one more repair and calibration, even of an unchanged
   plan when no verdict was taken. A still-broken harness parks again. Proof unavailable
   still **fails** after its repairs, or when a repair leaves its plan unchanged.
   Every calibration, plan, and harness commit stays on the record.
5. **Cycles**, at most `cycles` of them. In each, the tuner is given the ranked
   opportunities and every earlier Cycle's result, and commits one change on the Run's
   branch. Collie runs the Run's checks, all but those left to CI, and measures the
   checkout against the tree the Cycle started on. The Cycle is kept only where those checks pass,
   the primary metric shows a `gain` and every guardrail holds. Otherwise the tuner takes
   back only that Cycle's commits, with `git reset --keep` to its starting commit, and does
   nothing where a commit landed after the Cycle or uncommitted work would be lost. Collie
   then checks that the head and files are that tree again before anything else; a revert
   that leaves another tree fails the Run, naming both, rather than lose anyone's work. The findings are rewritten after each Cycle. A reverted Cycle, or one that
   changed nothing, still counts, and a restarted host resumes in the Cycle it was in.

   If the host refuses a Cycle's Measurement, its Step parks with the reason. Resume
   measures again. A refused final Measurement also parks its Step and measures again on resume.

   The Cycles stop early, with the reason in the Run's log and its findings, when the tuner
   says no measured opportunity is left or names an unsafe tradeoff, when two Cycles in a
   row are not kept, or when `wall_time` is spent. `wall_time` counts from the Run's start
   and is read before each Cycle: it never interrupts one, and never cuts short Discover,
   Harness or Calibrate, or anything after the Cycles. Spent by the end of Calibrate, it
   means no Cycle runs before the question below.

6. **Progress.** Once automatic cycling stops, and calibration did not rule proof out, the
   Run asks **Are you happy with the progress?** The question shows each Cycle, kept or
   reverted, with each metric's verdict, ratio and 95% interval as the host measured it,
   and why the Cycles stopped. It takes your own words, starting with Yes or No. An answer
   that starts with neither is asked again, as `progress-N-again`, and nothing else
   happens. The whole answer is written to the Run's log as the decision.
   - **No, keep improving:** the work and the harness stay, one more Cycle runs and the
     question comes back with that Cycle in it. A No runs it past `cycles` and `wall_time`,
     as often as you answer No: the budgets bound only the automatic Cycles, and Cycle
     numbers keep rising.
   - **Yes, prepare for release:** with no Cycle kept, the Run ends with its findings and
     nothing else. Otherwise Collie archives the benchmark material in the Run's `archive/`:
     the harness commits as patches under `harness/`, the plan as `plan.json`, every
     Measurement raw in `measurements.jsonl`, and a `README.md` with each Measurement's
     revisions, verdicts and intervals and the `collie measure` command that reproduces
     them. Then **Cleanup**: the tuner takes off the branch, in new commits, the harness,
     the instrumentation and counters added only for it, and any setup only this Run
     needed. Collie checks that none of the harness paths is left. Words after Yes are
     recorded as a tradeoff you accept. They change no verdict; see below.

   A restarted host never asks again a question already answered, and never runs a Cycle,
   the cleanup or a `final` Measurement twice.

7. **Integrate.** With a Cycle kept, Collie merges the default branch where it has moved,
   and the tuner settles a conflict. The host makes the base tree again at the merge base
   the merge request will target, and takes a `final` Measurement of the branch against it.
   The branch no longer carries the harness, so the host measures it in a scratch worktree
   at its head with the harness commits applied, and the performance gate judges the tree
   that ships.
   Where the default branch moved, the branch is also measured against the base the Run
   started from, for the merge request.
8. **Review.** The shared review, with a Tune-up prompt, judges `behavior_preserved`
   (behaviour, APIs, accessibility, reliability, security, data integrity, no weakened test
   or disabled validation) and `measurement_valid` (realistic fixtures, no hidden caching
   tradeoff, the harness apart from the product, no secret or personal data in what is
   published). The tuner fixes what blocks in a bounded rally of review-and-fix rounds, and
   each review round starts with a new `final` Measurement of the tree it reads.
9. **Checks** and **Merge request**, through the [Delivery](#delivery): Collie runs the
   Run's checks on the tree, the tuner fixes what they lack, opens the merge request and
   fixes what a check left to CI fails on its head. A gate or CI fix that moves the tree is
   measured and reviewed again before the outcome is read. The merge request's description
   is `handoffs/tune-up-merge-request.md`, which Collie writes from the Measurements, with
   credential-shaped values taken out: the base and candidate table with each metric's
   ratio and interval, any tradeoff you accepted under **Accepted tradeoffs**, apart from
   the verdicts, the commands and harness commits, the guardrails
   and Cycles not kept, the checks and the review, the opportunities left, what to monitor after
   deploying, and, collapsed, every sample of the `final` Measurement, the frozen plan,
   every plan and `final` Measurement, and the repository's commands to reproduce it.
   Run ids and archive paths stay in the Run's record. A CI fix posts the replacement
   evidence as a note; a refusal fails the Run with the host's reason.
10. **External report**, at whichever end the Run reaches, after the merge request or with
    its findings alone. Discover and each Cycle hand on what only another repository could
    change, and Collie writes each to `handoffs/tune-up-external.md`: the owning repository
    and team where known, evidence links, the journey, the change it needs, its estimated
    impact apart from anything measured, acceptance criteria and how it relates to the local
    change. Each is keyed by a digest of its repository and change, the same in any Run.
    With `external` at `ask`, each finding is put to you one at a time, with `Ignore` and
    `Post` only, its question showing the finding. A finding with no known team asks for the
    team in your own words first. Post has the tuner search Linear, read-only, for the issue
    carrying the key's marker and for open issues asking for the same change, and file one
    issue carrying the marker in a hidden HTML comment only where it found none.
    Searches still recognise earlier issues whose marker was visible. A finding that already matched an
    issue when it was found is recorded as `existing` and not asked. Your answer and the
    issue's URL go in the Run's log. A host restarted while an issue was being filed never
    files blind: it searches again, records the issue it finds, and otherwise asks again,
    saying an earlier Post may have filed it. With no Linear MCP server in Claude Code, the
    report is written, nothing is asked, and the log says why. `report` writes the report
    and asks nothing, and `off` writes none. None of it counts toward a Measurement, the
    outcome or the merge request's readiness.

**Ends:** with `handoffs/tune-up-findings.md` in its Run directory, and with a merge request
only where `performance` is proved: a `final` Measurement of the delivered head against the
merge base showing a `gain` with every guardrail held, the checks passing, and a review of
that same tree reporting both `behavior_preserved` and `measurement_valid`. Each end says
which result it reached:

- **verified gain**: the merge request;
- **no gain**: no Cycle was kept, or the `final` Measurement shows no gain or a guardrail not
  held. There is no merge request and the Run is not failed. Its result is that file, then
  `no gain:` and why the Cycles stopped or the `final` Measurement's verdict;
- **proof unavailable**: calibration and its repairs could not make the plan provable.
  The Run fails, its reason that file, then the class and each metric.

A **harness broken** after its repairs parks at Calibrate, retaining its work for resume.
A refused Cycle or final Measurement also parks; resume measures again. These parks are
not terminal results, and a Measurement's verdict remains terminal.

With no gain, the Run is back on its base tree: with no kept Cycle the branch already is, and a change that lost its gain is dropped back to the base
tree at the latest merge base, in a commit that changes only the files it needs, keeps
uncommitted work, and takes back nothing once a commit not the Run's own is on the branch,
which Collie checks from the trees, failing the Run naming both where the drop did not land. A fix after the merge
request is open that loses the gain or a reviewer's verdict fails the Run, saying the merge
request is not ready and why, on the merge request too. A forge that refuses the merge
request fails the Run with the forge's reason. A harness commit touching a path outside its
harness paths fails the Run, naming the paths. A cleanup that leaves a harness path fails the
Run, naming it.

A tradeoff you accepted with your Yes keeps a `final` Measurement whose primary gains but
whose guardrail is not held from being dropped. The description is written with the
tradeoff, but the gate is unchanged and still finds the guardrail not held. The Run fails
before any merge request opens, naming the guardrail and the tradeoff. The tuned branch and
the description stay for you to open the merge request yourself.

**Never:** load against production, which it only reads, bounded; auto-merge; a deploy; a
change to another repository; or an issue filed without your Post.

Its Flow forecasts Discover, Harness, Calibrate, Repair, Cycles, Progress, Cleanup, Integrate,
Review, Checks, Merge request and External report.

Module: [`workflows/tune-up.workflow.ts`](../workflows/tune-up.workflow.ts), with its
prompts in [`workflows/tune-up.md`](../workflows/tune-up.md) and its agent's Persona in
[`personas/tuner.md`](../personas/tuner.md).

## `heal`

**For:** a parked Run Collie's own recovery could not move. You never start it: the host
does, once per park, before the park would tell you it needs you. See
[Stop and resume](cli.md#stop-and-resume) for when.

**Input:** `run` and `park`, the parked Run and the park it is for.

**What happens:** one healer reads everything about the parked Run (its record, its agents'
panes and transcripts, its checks and pipeline), tells the agent that missed something what
it missed, and resumes the Run. It never does the Run's work. The host refuses everything
else from it: answering a Decision, lifting a Hold, undoing a Stop, taking an offer, and
anything on another Run. Its resume applies only while the Run is still at the park the
Heal was started for and neither it nor a Run under it has a Stop, checked as one change with any Stop. It returns `{ diagnosis, diagnosis_complete, actions, result, needs_person, finding }`,
where `result` is `resumed` or `escalate`, `diagnosis_complete` is `false` only where the
evidence did not establish the cause (the same park then gets another Heal), `needs_person`
says why only a person can move the Run and is required with `escalate`, and `finding` is
required: `collie_defect`, `key`,
`root_cause`, `fix`, `regression`, `title`, `observed`, `expected` and `issue`, stated for
everyone who runs Collie. Before it starts, its healer is given Collie's open issues on
github.com/cego/collie, and `issue` names the one, open or closed, about the same cause
whatever its key, or is `null`. An Output without a finding, or an escalation without
`needs_person`, is sent back for repair. The host judges the parked Run's facts, never
`result`, and files the finding on Collie's repository
([Stop and resume](cli.md#stop-and-resume)).

The host finds it by its declaration, `heals: true`, never by its id; a project's fork that
declares it replaces the shipped one.

Its Flow forecasts one Step, Heal, which produces evidence.

Module: [`workflows/heal.workflow.ts`](../workflows/heal.workflow.ts), with its prompt in
[`workflows/heal.md`](../workflows/heal.md) and its agent's Persona in
[`personas/healer.md`](../personas/healer.md).

## `helper`

**For:** short, focused delegation spawned by another Run through [`collie delegate`](cli.md#collaboration-threads)
(or MCP `collie_delegate`). You normally start it from an agent via `collie delegate` rather than
from the board.

**Inputs:** `goal` (what the helper must investigate or draft), `mode` (`read-only` by default, or
`isolated-worktree`), `thread` (the Collaboration Thread shared with its parent), and `parent`
(optional parent Run id).

**What happens:** one helper agent runs inside the caller's Task with the `short` (`5m`)
prompt-cache TTL policy so short delegations avoid extended cache-write premiums. In `read-only`
mode, the host runs the helper in an isolated detached worktree containing the caller's current
working-tree diff and untracked files, keeping the caller's checkout unchanged. In
`isolated-worktree` mode, the host creates a detached git worktree from `HEAD` for isolated edits.
While working, the helper can ask clarifying questions on its linked Thread via `collie ask`.
When it delivers its final report via `collie reply` (or finishes with its structured
`{ summary, findings }` Output), the host delivers the report to the parent, closes the helper's
pane (`closes: "reported"`), and removes its worktree. Answering an open question addressed to the
helper does not close it.

Guardrails enforce at most 4 concurrent helpers per Task (`DelegationConcurrencyLimit` on
overflow) and a maximum nesting depth of 2 (escalating depth-3 requests to `human` with a Collie
Decision). When a parent Run finishes, stops, or fails, the host recursively tears down all active
child helpers and cleans up their worktrees; active helpers survive graceful host restarts and are
recovered on startup.

Its Flow forecasts one Step, Help.

Module: [`workflows/helper.workflow.ts`](../workflows/helper.workflow.ts), with its prompt in
[`workflows/helper.md`](../workflows/helper.md) and its agent's Persona in
[`personas/helper.md`](../personas/helper.md).
