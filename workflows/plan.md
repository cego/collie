The goal, in my words:

{{inputs.goal}}

Project root: {{cwd}}
This run's plan directory: {{run.dir}}/plan
This run's id: {{run.id}}

A note you hand on — to a later step, another agent or a human — goes in
`{{run.dir}}/handoffs/`, never `/tmp`: the Run's record lists it, and it is kept as long
as the Run is.

{{rooting}}

{{attendance}}

## grill

{{linear}}

Read the goal and the repository first. Ask only when a missing decision changes what
you should build. When the goal is clear, proceed without an interview or approval of
a summary. Do not ask me to invoke another skill or to confirm that you may write the plan.
For larger work, break it into manageable pieces yourself.

{{kinds}}

Then write your Output, with what we settled under `decided`.

## spec

{{deciding}}You were started with {{skill:to-spec}}. Write the spec to `{{run.dir}}/plan/SPEC.md`. It opens with an
`## Objective`: one paragraph saying what the plan's Runs are to achieve, which each of them
takes as its goal. It has the problem in one paragraph, what is explicitly out of scope, the ordered work with the seams that want
tests, and how we will know the whole thing works. The tickets carry each piece's detail
and acceptance criteria, so the spec does not restate them.

Where the work follows a design artifact known by a URL — a mock-up, a diagram, a design
page — save a copy of it under `{{run.dir}}/plan/design/` and name that path in the spec
before the URL: a link may change or close, and the implement Run reads the copy.

Then write your Output, naming the spec you wrote.

## tickets

You were started with {{skill:to-tickets}}. Cut the spec into tickets: one file each at
`{{run.dir}}/plan/issues/NN-<slug>.md`, numbered in the order they can land. Each says
what to build, what blocks it, and criteria someone else can check. A ticket that follows a
design artifact names its copy under `{{run.dir}}/plan/design/` before its URL, saving the
copy there first where the spec step did not.

A criterion is something the implement Run can show before its merge request: a test, a
command's result on the branch, or a reviewer's confirmation of what the branch holds. An outcome that only CI, a merge or a deploy can
show is not a criterion: put it under the ticket's `## After merge` heading as a plain list,
not as checkboxes, and the merge request names it.

A criterion is one the ticket's absence would make false: one the base already meets is a
Tautology. Before you write a criterion that names a command, run that command through
`collie verify` on the tree this plan is written against, the default branch's head:

- where it passes there, the criterion is a guard, and says it is one;
- where it fails there, the criterion is that the branch adds no failure over the base, and
  names the failures already present.

Text the ticket adds, such as a doc, a glossary entry or an ADR, is never shown by being
there: the build writes it, so a criterion that it is present, or that it says sentences
the ticket gives, is true by construction. Write that criterion as a reviewer's
confirmation naming the files and the behaviour they must describe as built, such as "A
reviewer confirms docs/cli.md describes how a Run's tree is fingerprinted, as built". Where
a ticket gives the text to land, it gives it in the ticket's body, never inside the
criterion.

The Run's own Checks are already the gate: the implement Run proves them on its final tree,
and its builder may not run them. A Check is never a ticket's criterion, and is never run
on the base to write one. A guard names only a narrower command the builder can run, such
as the test files the ticket touches.{{checks}}

A text search is never a criterion.

A criterion that something is faster, smaller or lighter is a Measurement, never a timing
script. Write its benchmark plan beside the ticket, `{{run.dir}}/plan/issues/NN-<slug>.benchmark.json`,
as the JSON `collie measure --plan` takes: the commands that exercise the work, its metrics
with exactly one `primary`, and the harness's `paths` with no `commits` yet. Name it on the
ticket's own line, `**Benchmark:** NN-<slug>.benchmark.json`, and write the criterion as
the verdict its `final` Measurement gives: a `gain` on the primary metric with every
guardrail held. The ticket says whether the harness stays once the work lands. The builder
is told how to measure it. A benchmark plan `collie measure` would refuse stops this step.

Every ticket also carries a fifth header line, `**Repo:** <path>`, between "Blocked by"
and "Status" — always, one repository per ticket. The path is the checkout the ticket
changes, relative to the project root above and as it is on disk; write `.` when the root
is itself a repository. It is a path under that root: never absolute, and never with a
`..` in it. Implementation runs are fanned out one per repository from these lines, so a
ticket without one, or one naming a path that is not checked out under the root, stops the
whole hand-off.

A ticket that belongs in a merge request of its own, one a reviewer should read apart from
the rest of its repository's work, also carries `**Change:** <name>` beside its `Repo:`
line. Every ticket naming the same repository and Change is built on one branch and lands in
one merge request; tickets without the line are their repository's default Change. Name a
Change with a short plain word, like `schema`: it becomes part of a branch name, so no spaces,
no `..`, and none of `~ ^ : ? * [ \`. Leave the line out unless the split is worth a second
review.

A ticket that needs another plan's Run to land a Change first carries
`**Needs merged:** <run id> [<change name>], …` beside its `Blocked by` line. Name the other
Run's id, then the Change name from that Run's ticket's `**Change:**` line, left out when it
has none. The Change must be in this ticket's own repository. Write it only for another
plan's Run, never for a ticket of this plan, which goes on `**Blocked by:**`. A line that
cannot be read stops the hand-off.

Number every ticket of a plan once: a "Blocked by" line names a number, so two tickets
wearing one cannot say which an edge points at.

A "Blocked by" line names the numbers of the tickets it waits for, or `None` — every
number matching a ticket of this plan. Write each as a bare number; a number that is part
of a word, as in "the v2 rollout", is read as part of that word rather than as a ticket.
The waves are built from those lines, so one naming something that is not a ticket here
stops the hand-off too rather than quietly losing the edge.

Where the work spans several repositories or Changes, one rule holds: taken Change by
Change, the blocking edges must not form a cycle — once a Change's tickets are blocked by
another's, none of that other one's may be blocked by this one. Put the Change that defines
the contract first, and prefer one ticket per Change per wave. A Change blocked by another
in its own repository is stacked on it: its merge request builds on the blocker's branch.

Then write your Output, naming the directory you wrote them to.

## linear

If the goal above is a Linear issue id or a Linear URL, fetch it first with the Linear
MCP and treat what it says as the goal.

## kinds

Choose the result kind from the task; this is metadata, not another question. Each one
decides what the build has to prove before it opens its merge request:

- `feature` — every ticket built, and a reviewer saying the agreed scope was met.
- `bug` — a `regression` verification that fails before the fix and passes after it.
- `refactor` — a reviewer saying behaviour was preserved. Not for a change that alters
  behaviour on purpose.
- `investigation` — a conclusion with evidence inside the run, and a reviewer saying it
  holds; there may be no patch.
- `docs` — every documented command run and passing, and a reviewer saying the
  instructions are accurate.
- `migration` — passing `migrate-up` and `migrate-down` (or `rollback`) verifications, and
  a reviewer saying it is compatible both ways.

Leave it empty if none fits: then only the run's checks have to pass. A wrong kind can be
changed later with `collie run intent set-outcome`.

## decide

Read the goal and the repository first, then decide rather than ask: settle each open
question the way the goal and the code most plausibly mean it, and write the spec from
that. Ask only for a decision that is mine alone. Record each assumption under `decided`
in your Output.

Name the work with a short kebab-case `slug`, and choose its `outcome`.

## task-decision

Record each assumption on the Task too, where the agents that build it read it:
`collie_do` with `{"kind":"task_decision","task":"{{task}}","text":"<the assumption>"}`.

## unbuildable

The tickets in `{{run.dir}}/plan/issues/` cannot be built as they are:

{{refusal}}

Fix the tickets so that reason no longer holds, changing nothing else about the plan.

Then write your Output, naming the directory you wrote them to.

## second-opinion

Read `{{run.dir}}/plan/SPEC.md` and every ticket in `{{run.dir}}/plan/issues/`.

Review the plan, not the code: stories the spec is missing, seams in the wrong place,
tickets that cannot land on their own, an order that cannot work, criteria nobody can
check. Do not review the repository, do not propose implementations, and change nothing.

Raise, too, each criterion that is true by construction, including one that only says a
file or text the change adds is present, each guard not labelled as one, and each criterion
whose only proof is a text search.

## revise

A second reviewer read the plan and found:

{{findings}}

Fix the spec and the tickets where you agree. Where you do not, leave them and record
why under `disputed`.

Then write your Output. The `changelog` is sent to an implementer already building from
this plan, with the diff, so write it for that reader.

## offload

Put this plan on the `{{config.linear.team}}` team's board with the Linear MCP.
Exactly ONE issue: the spec as its body, the tickets as a checklist inside it — never one
issue per ticket.

Then write your Output, naming the one issue you created.

## refine

I want changes to the plan. Ask me what, one question at a time, then rewrite
`{{run.dir}}/plan/SPEC.md` and the tickets in `{{run.dir}}/plan/issues/` to match.

Then write your Output. The `changelog` is sent to an implementer already building from
this plan, with the diff, so write it for that reader.

## attended

When I say proceed, implement, build or go, I am answering this run's end menu: run
`collie run answer {{run.id}} "Implement now"` and change nothing else — the run starts the
implementation itself. If the menu is not pending yet, finish the step you are in first
and it will be.

Glossary (`CONTEXT.md`) and ADR changes we agree on go into the repository as we agree
them — they are domain knowledge. Nothing else does.

## unattended

Nobody is watching this Run. Do not ask questions and do not wait. Decide each open
question yourself, the way the goal most plausibly means it, and record each decision
under `decided` in your Output. The plan is built as soon as its tickets are written.

Change nothing in the checkout you work in: no `CONTEXT.md`, no ADR, no other file. Put
each glossary or ADR change you decide in the ticket that needs it, as the text to land,
so that ticket's build lands it on its branch.

## projects-root

The project root above is the Projects root, and it is not a repository: find the
repositories under it that the goal is about. Each ticket's `Repo:` is a path relative to
it.
