# A Project keeps its own artefacts

**Status: draft.** Decided by the plan of run-5b4d3629 (Collie Desktop redesign, slice 1),
approved by the human on 2026-12-09. Amends
[ADR-draft-a-run-retains-its-material-by-revision](draft-a-run-retains-its-material-by-revision.md),
builds on [ADR-draft-a-project-describes-itself](draft-a-project-describes-itself.md), and
leaves [ADR-0046](0046-an-attachment-is-uploaded-once-and-belongs-to-the-run.md) as it is.

## What was true before

As of `cego/collie@88eaaa8e`:

- **Every Artefact belongs to a Run.** It is addressed by installation, Run and id, and its
  snapshots live in that Run's directory and go away when the Run is cleaned up.
- **Material for the whole Project has nowhere to live.** The design, the brief or a decision
  record can be attached to one Run only, and each new Run has to be given the same files again.
- **A Run-owned address is part of Output contracts.** A report is returned as
  `installation, run, id`, and older Desktops decode `run` on every artefact they list.

## Decision

**D1. An Artefact's owner is a Run or a Project.** Its address is installation, owner and
id, where the owner is a `run-…` or `project-…` id. A Run-owned artefact keeps `run`
exactly as today and also carries `owner`. A Project-owned artefact has `owner` and no
`run`. Nothing stored is migrated: a Project's entries sit in the same catalogue with the
Project's id where a Run's id goes. Output contracts that return `installation, run, id`
are unchanged.

**D2. A Project artefact is a snapshot at registration.** Its revisions are immutable and
`seen` names an exact revision, by the rules a Run's artefact follows. Registering it again
with changed content, or a link with a new version, makes the next revision. Nothing follows
its source in the background: a new revision comes only from registering again. Its blobs
live under the Project's state on the host that keeps the Project, outside any Run's
directory, so no Run's cleanup removes them.

**D3. Only a request that asks for Project artefacts gets them.** A Run's artefact list never
holds one, and search returns them only when asked to include them or given a Project. So an
older Desktop, which expects `run` on every artefact, never receives one it cannot decode.

**D4. A Run started in the Project is given them as inputs, by reference.** Its Task briefing
lists each artefact the Project has not removed, with its title, kind and revision and how to
read it: a link's URL, or a file's `collie_artefacts` call and retained path. Nothing is
copied into the Run, and the Run cannot change them. A Run on a Machine that does not keep
the Project gets one pointer to the read (`collie_project` on the Machine that keeps it)
instead of the list. A Run's own **Attachments** are
unchanged: they are still what that Run was given, uploaded once and owned by it.

**D5. Any Actor may register one, and the registration is a receipt.** A human, the Project
chat or a Run's agent registers it, with `collie_do artefact_register` naming the Project in
place of a Run. The registration records its Actor, and Desktop shows who attached an
artefact when it was not the human.

**D6. Only the human removes one, and anyone may restore it.** The human decided this on
2026-12-09. Removal is allowed only to an Actor that speaks for the human (`speaksForHuman`,
as in ADR-draft-a-project-describes-itself D2). An agent is refused with "only the human
removes a Project artefact; ask them". Removal hides the artefact from the Project's list, the
briefing and search, records when and by whom, and keeps its record and blobs. Restoring
clears the mark and is open to any Actor.

## What this amends

In ADR-draft-a-run-retains-its-material-by-revision:

- **The catalogue is Run-owned.** It now holds Project-owned entries too, addressed by owner
  (D1). Its discovery keys, revisions, receipts and previews apply to them unchanged.
- **"Snapshots belong to the owning Run and disappear with its cleanup."** That holds for a
  Run-owned artefact. A Project-owned artefact's snapshots belong to the Project and are kept
  even when removed (D2, D6); none is deleted and no retention limit applies yet.
- **"A side job rotates through … retained Runs."** The background refresh visits Runs only,
  never Projects (D2).
- **"Catalogue changes notify only their Run."** A Project-owned change notifies its Project,
  not a Run.
- **Previews are fenced by installation, Run, id, revision …** For a Project artefact the
  owner stands where the Run did.

## Invariant 1

AGENTS.md's first invariant allows a refusal that binds an agent and not a human only for a
harm only an agent could cause. D6 names it. A Project's artefacts are context the human put
there for every later Run in the Project. An agent that removes one takes that context away
from all of them, and no Run that starts meanwhile knows it was ever there, so they go without
the design, the brief or the decision the human chose to give them. A human removing their
own material causes no such harm: it is their decision what the Project carries.

Nothing else is held back from an agent. Registering adds context and is shown as a receipt,
so the human sees what an agent attached and can remove it. Restoring can only give context
back, so binding it to the human would protect nothing: it would be ceremony. An agent that
thinks an artefact is stale asks the human, as the refusal tells it to.

## Considered and rejected

- **Copying Project artefacts into each Run as Attachments.** Every Run would hold its own
  copy, a later revision would never reach Runs already started, and the human would remove
  the same file from many places.
- **Letting any Actor remove one and showing it as a receipt.** A receipt is read after the
  fact, by which time every Run started meanwhile has gone without the material.
- **Deleting a removed artefact.** Removal would be final, and Undo would be impossible.
- **Following a Project artefact's source for changes.** A Project's material is what the
  human chose to give, at the time they gave it; a new revision is registered on purpose.
- **A new catalogue for Projects.** The same catalogue with an owner keeps revisions, seen and
  previews one mechanism, and needs no migration.

## Consequences

- Material for the whole Project is attached once and reaches every Run started in it.
- An Artefact reader that handles both owners reads `owner`; one that knows only Runs keeps
  reading `run`, and is never sent a Project-owned artefact.
- A removed artefact's blobs stay on the host until a later retention decision.

When this lands, CONTEXT.md's **Artefact** names both owners and **Project** says it keeps its
own artefacts, which its Runs are given.
