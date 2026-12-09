# A Project names its repository

**Status: accepted, to be built.** Amends
[ADR-draft-a-projects-board-and-chat-share-a-scope](draft-a-projects-board-and-chat-share-a-scope.md):
it narrows "A Project is its Tasks, across repositories and Machines, with no folder of its
own." A Project is still its Tasks, but it may now name one repository. Builds on
[ADR-0050](0050-a-merge-request-is-its-forges.md) (a merge request is its forge's) and
[ADR-draft-a-tasks-work-is-what-its-runs-worked-on](draft-a-tasks-work-is-what-its-runs-worked-on.md).
Keeps [AGENTS.md](../../AGENTS.md) Invariant 1.

mk has almost no Projects, and nearly every Task shows "No Project". Creating a Project takes
only a name, and nothing ties it to the repository its work happens in. Nothing points out
which Projects mk should have, and Tasks without a Project have no place of their own. A
Project's backlog reaches only agents, as text from `collie_linear`, and only from Linear,
while Collie's own backlog is GitHub issues.

## Decision

**D1. A Project may name one repository.** It is named by its forge identity: host and path,
lower case, as an [MR id](../../CONTEXT.md)'s project is written (`github.com/cego/collie`).
The repository is context. It feeds the Project's Backlog, Suggested Projects and the README
prefill of its description. It never bounds the Project's Tasks, which still span
repositories and Machines, and a Task is never filed by the repository it works in.

**D2. The Backlog's source is derived, never configured.** It is the Project's linked Linear
project, else its repository's open forge issues (GitHub, and GitLab through the same forge
read), else none. Each item is shown beside the Task that took it in. Reading the Backlog
takes nothing in.

**D3. A forge issue becomes a Task through `issue_intake`,** the way `linear_intake` takes a
Linear issue: it queues a Task, files it into the Project and records the link. The same
issue taken in again opens its existing Task on that host, unless a distinct Task is asked
for. Unlike Linear, there is no claim across Machines: two Machines may each make a Task of
one forge issue.

**D4. A Suggested Project is derived from a host's unsorted Tasks.** A Task is in at most
one suggestion:

- A repository suggestion is made for a repository under the Projects root that unsorted
  Tasks work in and that no unarchived Project names. An archived Project does not hide it,
  so a Project the human undid is still suggested. It carries a Linear project when every
  linked issue among its Tasks belongs to one Linear project that no Project links, and
  that Linear project is then its Backlog's source once created.
- A Linear-only suggestion is the fallback: it is made only from unsorted Tasks with no
  repository under the root, whose linked issues share a Linear project that no Project
  links.
- A Task working in two repositories is in neither and waits for a human Move.

It is never made for every repository under the root, only for ones with unsorted Tasks.
Nothing is recorded until someone creates one or dismisses it ("Not now"). A dismissal is
kept by the host and the suggestion is no longer served.

**D5. The setting `projects.create_suggested` decides only what Collie does on its own.** It
is "ask me" by default, or "create them".

- Under "create them", the host creates each new suggestion itself, as Actor `collie`,
  and moves its Tasks in. It never creates one that any Project, archived ones included, was
  ever created from or ever named, including a repository a Project named before it was
  changed or cleared. So a Project the human undid (archived, its Tasks sent back to
  Unsorted) is not made again. An undone repository suggestion is still suggested under
  "ask me" (D4). An undone Linear-only one is not, because the archived Project still links
  its Linear project. Under "create
  them", any actor may create from a suggestion or dismiss one.
- Under "ask me", creating from a suggestion and dismissing one are allowed only when the
  Actor speaks for the human, by the rule `project_describe` uses: `desktop`, `board`,
  `cli-tty`, or chat carrying the human's `said`. An agent is refused, and the refusal says
  the setting asks mk. Reading suggestions stays open to everyone.

**D6. Nothing here gives an agent a new way to remove a Project.** mk's rules stay: only the
human removes a Project artefact, and the Project Manager never archives a Project. Undo of
a Project Collie created is the existing `project_archive` and `task_file`, sent by whoever
sees its receipt.

## Why "ask me" holds agents back

mk decided on 2026-12-08 that creating a suggested Project needs a human yes by default. A
suggestion is Collie's guess about how mk organises work, and the default exists so that no
guess becomes a Project until mk agrees with it. An agent creating from one would be Collie
answering its own guess, which is exactly what "ask me" withholds. An agent dismissing one
would hide it from mk, the only one the default asks. So under "ask me" these two acts are
the human's, through any door that speaks for them, chat included when it carries the
human's words. This binds a concrete harm only an agent could cause: deciding mk's question
for mk. It is not ceremony under Invariant 1, because mk can lift it by choosing "create
them", and under that setting every actor may create.

## Considered options

- **A backlog source setting per Project.** Rejected: the Linear link and the repository
  already say where the backlog is, and a third setting could only contradict them.
- **Suggest every repository under the Projects root.** Rejected: most are not work mk is
  doing now, and the sidebar would fill with Projects nobody asked for.
- **File a new unsorted Task into the Project whose repository it works in.** Rejected for
  now: the repository is context, not a bound (D1). A Task stays in Unsorted until a Move or
  a suggestion files it.
- **Claim a forge issue across Machines, as Linear does.** Rejected: a forge issue has no
  field Collie owns to record the claim in, and two Tasks of one issue on two Machines is
  rare and visible.
- **Let any actor create from a suggestion under "ask me".** Rejected, see above.

## Consequences

- The Project record gains an optional `repository`, the host keeps every repository and
  Linear project a Project has ever named or been created from, and the `origin` a Project created from a
  suggestion records: the suggestion, who created it, whether Collie did it on its own, and
  the Tasks it moved.
- `linear_intake` records the issue's Linear project, so Linear suggestions can be made.
  Earlier intakes carry none, and nothing is backfilled.
- Suggestions are re-derived when the host is told something that can change them, never on
  a clock ([ADR-draft-the-host-works-only-when-asked-or-told](draft-the-host-works-only-when-asked-or-told.md)).
- A Task with two repositories is never suggested and waits for a human Move.
- The README prefill of a Project's description reads the Project's repository checkout
  under the Projects root, not the checkout its latest Run used.
