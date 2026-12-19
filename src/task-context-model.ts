// WARNING: no I/O and no Bun-only import: the board model, which a browser bundles, carries these.
import { Schema } from "effect";
import { Artefact } from "./artefact-model";

export const SpecTicketView = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  blockedBy: Schema.Array(Schema.String),
  repo: Schema.optionalKey(Schema.NullOr(Schema.String)),
  criteria: Schema.Array(Schema.String),
  afterMerge: Schema.Array(Schema.String),
});

export const SpecView = Schema.Struct({
  revision: Schema.Finite,
  at: Schema.String,
  actor: Schema.String,
  rationale: Schema.NullOr(Schema.String),
  objective: Schema.String,
  done: Schema.NullOr(Schema.String),
  text: Schema.String,
  tickets: Schema.Array(
    Schema.Struct({ ...SpecTicketView.fields, text: Schema.optionalKey(Schema.String) }),
  ),
  // WARNING: where it came from, so an adopted revision opens its Run's plan as it stood.
  source: Schema.NullOr(
    Schema.Struct({
      kind: Schema.String,
      run: Schema.NullOr(Schema.String),
      machine: Schema.NullOr(Schema.String),
      plan: Schema.NullOr(Schema.String),
      planDigest: Schema.NullOr(Schema.String),
    }),
  ),
});

export const PostView = Schema.Struct({
  seq: Schema.Finite,
  id: Schema.String,
  kind: Schema.String,
  at: Schema.String,
  actor: Schema.Struct({ by: Schema.String, kind: Schema.String }),
  text: Schema.String,
  about: Schema.Array(Schema.String),
  source: Schema.NullOr(
    Schema.Struct({
      kind: Schema.String,
      run: Schema.NullOr(Schema.String),
      agent: Schema.NullOr(Schema.String),
      revision: Schema.NullOr(Schema.Finite),
    }),
  ),
});

export const TaskContextRead = Schema.Struct({
  task: Schema.String,
  label: Schema.String,
  instruction: Schema.NullOr(Schema.String),
  current: Schema.NullOr(SpecView),
  spec: Schema.NullOr(SpecView),
  revisions: Schema.Array(SpecView),
  criteria: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ticket: Schema.String,
        criterion: Schema.String,
        tick: Schema.optionalKey(
          Schema.Struct({
            ticked: Schema.Boolean,
            by: Schema.Struct({ name: Schema.String, origin: Schema.String }),
            at: Schema.String,
          }),
        ),
      }),
    ),
  ),
  // WARNING: present only where two revisions were named: the Plan view compares them and no other.
  comparison: Schema.NullOr(
    Schema.Struct({
      from: Schema.Finite,
      to: Schema.Finite,
      rationale: Schema.NullOr(Schema.String),
      sections: Schema.Array(
        Schema.Struct({
          heading: Schema.String,
          added: Schema.Array(Schema.String),
          removed: Schema.Array(Schema.String),
        }),
      ),
      addedTickets: Schema.Array(SpecTicketView),
      removedTickets: Schema.Array(SpecTicketView),
      changedTickets: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          title: Schema.String,
          added: Schema.Array(Schema.String),
          removed: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
  activity: Schema.Struct({ posts: Schema.Array(PostView), older: Schema.Finite }),
  decisions: Schema.Array(Schema.String),
  unresolved: Schema.Array(Schema.String),
  // WARNING: absent for a Task with no confirmed Linear issue, or from an older host.
  linear: Schema.optionalKey(
    Schema.Struct({
      identifier: Schema.String,
      url: Schema.String,
      progress: Schema.Array(
        Schema.Struct({
          event: Schema.String,
          kind: Schema.String,
          state: Schema.Literals(["failed", "pending", "linked"]),
          text: Schema.String,
          at: Schema.String,
          url: Schema.NullOr(Schema.String),
          fix: Schema.NullOr(Schema.String),
        }),
      ).annotate({ identifier: "LinearProgress" }),
      // WARNING: rows the journal holds but cannot read, counted so none goes missing unsaid.
      unreadable: Schema.Finite,
    }),
  ),
});
export type TaskContextRead = typeof TaskContextRead.Type;

// WARNING: a Run is named with its installation, so Desktop opens it on the Machine that holds it.
export const TaskRunView = Schema.Struct({
  installation: Schema.String,
  run: Schema.String,
  workflow: Schema.String,
  state: Schema.String,
  created: Schema.String,
  finished: Schema.NullOr(Schema.String),
  evidence: Schema.Array(Artefact),
  unavailable: Schema.NullOr(Schema.String),
  // WARNING: a path on the Run's own Machine, absent once its worktree is gone.
  checkout: Schema.optionalKey(Schema.String),
  disposition: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literals(["merged", "abandoned", "superseded"]),
      ref: Schema.String,
      at: Schema.String,
      by: Schema.String,
      note: Schema.NullOr(Schema.String),
      // WARNING: machine is the successor's Machine name, absent when it is on this one.
      successor: Schema.optionalKey(
        Schema.Struct({ run: Schema.String, machine: Schema.optionalKey(Schema.String) }),
      ),
    }).annotate({ identifier: "TaskRunDisposition" }),
  ),
  takesOverFrom: Schema.optionalKey(Schema.Array(Schema.String)),
  parent: Schema.optionalKey(Schema.String),
  wave: Schema.optionalKey(Schema.Finite),
  change: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "TaskRun" });

export const TaskRunsRead = Schema.Struct({
  task: Schema.String,
  runs: Schema.Array(TaskRunView),
  older: Schema.Finite,
  unreadable: Schema.NullOr(Schema.String),
});
export type TaskRunsRead = typeof TaskRunsRead.Type;

export const TaskEvidenceRuns = Schema.Array(Schema.String).check(Schema.isMaxLength(100));
export const TaskRunEvidence = Schema.Struct({
  run: TaskRunView.fields.run,
  evidence: TaskRunView.fields.evidence,
}).annotate({ identifier: "TaskRunEvidence" });
export type TaskRunEvidence = typeof TaskRunEvidence.Type;

export const FinishedTaskView = Schema.Struct({
  installation: Schema.String,
  task: Schema.String,
  label: Schema.String,
  projectId: Schema.NullOr(Schema.Struct({ installation: Schema.String, id: Schema.String })),
  archivedAt: Schema.Finite,
  run: Schema.NullOr(Schema.String),
  runs: Schema.Finite,
  workflow: Schema.NullOr(Schema.String),
  // WARNING: a word, not a closed set, so a later Ending reaches an older Desktop, which reads one it does not know as finished.
  ending: Schema.optionalKey(Schema.String),
  mr: Schema.optionalKey(Schema.String),
  archivedBy: Schema.optionalKey(Schema.Literals(["age", "hand"])),
  // WARNING: only on a `merged` Ending into a branch other than the default branch; absent from a Task archived before it was recorded.
  mergedInto: Schema.optionalKey(
    Schema.Struct({ branch: Schema.String, shared: Schema.optionalKey(Schema.String) }),
  ),
}).annotate({ identifier: "FinishedTask" });

// WARNING: newest archived first; `next` is the cursor of the page after this one, null at the last.
export const FinishedTasksRead = Schema.Struct({
  tasks: Schema.Array(FinishedTaskView),
  next: Schema.NullOr(Schema.String),
});
export type FinishedTasksRead = typeof FinishedTasksRead.Type;

export const ChangeDid = Schema.Literals(["opened", "pushed", "none", "not-recorded"]).annotate({
  identifier: "ChangeDid",
});

// WARNING: oldest first.
export const PushedHeads = Schema.Array(
  Schema.Struct({ head: Schema.String, at: Schema.String }).annotate({ identifier: "PushedHead" }),
);

// WARNING: what a Run recorded, so a legacy bare number stays on its Run instead of being guessed.
export const ChangeRunView = Schema.Struct({
  installation: Schema.String,
  run: Schema.String,
  workflow: Schema.String,
  relation: Schema.Literals(["opened", "targeted"]),
  said: Schema.String,
  // WARNING: absent from an older host; `relation` keeps its two words so an older Desktop still decodes.
  did: Schema.optionalKey(ChangeDid),
  heads: Schema.optionalKey(PushedHeads),
}).annotate({ identifier: "ChangeRun" });

// WARNING: a Run that pushed to the merge request with no record naming it, so it has no `relation`.
export const ChangePushView = Schema.Struct({
  installation: Schema.String,
  run: Schema.String,
  workflow: Schema.String,
  did: ChangeDid,
  heads: PushedHeads,
}).annotate({ identifier: "ChangePush" });

export const TaskChangeView = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  url: Schema.NullOr(Schema.String),
  runs: Schema.Array(ChangeRunView),
  pushers: Schema.optionalKey(Schema.Array(ChangePushView)),
}).annotate({ identifier: "TaskChange" });

export const FindingDisposition = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["open", "dismissed", "taken"]),
  by: Schema.String,
  at: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  offer: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(Schema.String),
});
export type FindingDisposition = typeof FindingDisposition.Type;

export const ReviewFinding = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  judgement: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  disposition: Schema.optionalKey(FindingDisposition),
  note: Schema.optionalKey(Schema.String),
  basis: Schema.optionalKey(Schema.String),
  evidence: Schema.optionalKey(Schema.String),
  report: Schema.optionalKey(Schema.String),
  suggested: Schema.optionalKey(Schema.String),
  severity: Schema.String,
  title: Schema.String,
  file: Schema.NullOr(Schema.String),
  line: Schema.NullOr(Schema.Finite),
  detail: Schema.NullOr(Schema.String),
  end: Schema.optionalKey(Schema.Finite),
  side: Schema.optionalKey(Schema.Literals(["old", "new"])),
  quote: Schema.optionalKey(Schema.String),
  // WARNING: the head the review was recorded at; absent for a finding from before Collie stamped it.
  head: Schema.optionalKey(Schema.String),
});
export type ReviewFinding = typeof ReviewFinding.Type;

export const TaskReviewView = Schema.Struct({
  installation: Schema.String,
  run: Schema.String,
  workflow: Schema.String,
  source: Schema.String,
  agent: Schema.NullOr(Schema.String),
  synthesis: Schema.Boolean,
  revision: Schema.NullOr(Schema.String),
  change: Schema.NullOr(Schema.String),
  verdict: Schema.NullOr(Schema.String),
  findings: Schema.Finite,
  open: Schema.Finite,
  unavailable: Schema.NullOr(Schema.String),
  // WARNING: the merge request the reader opens, as the Run's record names it; null opens none.
  reviewed: Schema.NullOr(Schema.String),
  // WARNING: only findings with a file, a line and a head, each of which opens in the reader.
  located: Schema.Array(ReviewFinding),
}).annotate({ identifier: "TaskReview" });

export const TaskChangesRead = Schema.Struct({
  task: Schema.String,
  changes: Schema.Array(TaskChangeView),
  unresolved: Schema.Array(ChangeRunView),
  reviews: Schema.Array(TaskReviewView),
  unreadable: Schema.NullOr(Schema.String),
});
export type TaskChangesRead = typeof TaskChangesRead.Type;
