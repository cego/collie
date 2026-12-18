import { Schema } from "effect";
import { ParkCause } from "./park-cause";

export const RecoveryAction = Schema.Literals(["reminded", "rechecked", "resumed", "healed"]);
export type RecoveryAction = typeof RecoveryAction.Type;

export const ReportRunStatus = Schema.Literals([
  "complete",
  "ended",
  "failed",
  "suspended",
  "pending",
]);
export type ReportRunStatus = typeof ReportRunStatus.Type;

export const CountedSchema = Schema.Struct({
  count: Schema.Int,
  runs: Schema.Array(Schema.String),
});

const DispositionTallySchema = Schema.Struct({
  count: Schema.Int,
  runs: Schema.Array(Schema.String),
  share: Schema.NullOr(Schema.Finite),
});

export const WorkflowTallySchema = Schema.Struct({
  workflow: Schema.String,
  total: Schema.Int,
  complete: Schema.Int,
  ended: Schema.Int,
  failed: Schema.Int,
  suspended: Schema.Int,
  pending: Schema.Int,
  stopped: Schema.Int,
  withMr: Schema.Int,
  answered: Schema.Int,
  open: Schema.Int,
  rework: Schema.Int,
  verifications: Schema.Struct({
    pass: Schema.Int,
    fail: Schema.Int,
    unstable: Schema.Int,
  }),
});

export const MeasuresSchema = Schema.Struct({
  rounds: Schema.Struct({
    runs: Schema.Array(
      Schema.Struct({
        runId: Schema.String,
        reached: Schema.Int,
        cap: Schema.Int,
      }),
    ),
    median: Schema.NullOr(Schema.Finite),
    atCap: CountedSchema,
  }),
  dispositions: Schema.Struct({
    merged: DispositionTallySchema,
    superseded: DispositionTallySchema,
    abandoned: DispositionTallySchema,
  }),
  steering: Schema.Struct({
    runs: Schema.Array(
      Schema.Struct({
        runId: Schema.String,
        steer: Schema.Int,
        followup: Schema.Int,
        deliver: Schema.Int,
        correction: Schema.Int,
        byOrigin: Schema.Struct({
          human: Schema.Int,
          chat: Schema.Int,
          agent: Schema.Int,
          host: Schema.Int,
        }),
      }),
    ),
    byOrigin: Schema.Struct({
      human: CountedSchema,
      chat: CountedSchema,
      agent: CountedSchema,
      host: CountedSchema,
    }),
  }),
  verifications: Schema.Struct({
    total: Schema.Int,
    runs: Schema.Array(
      Schema.Struct({
        runId: Schema.String,
        total: Schema.Int,
        agent: Schema.Int,
        collie: Schema.Int,
      }),
    ),
    byCollector: Schema.Struct({
      agent: Schema.Int,
      collie: Schema.Int,
    }),
    repeated: CountedSchema,
    executableOnly: CountedSchema,
  }),
  parks: Schema.Struct({
    byCause: Schema.Array(
      Schema.Struct({
        cause: ParkCause,
        count: Schema.Int,
        runs: Schema.Array(Schema.String),
        toNextStep: Schema.NullOr(Schema.Struct({ median: Schema.Finite, max: Schema.Finite })),
        humanResumes: Schema.Int,
      }),
    ),
    byReason: Schema.Array(
      Schema.Struct({
        reason: Schema.String,
        count: Schema.Int,
        runs: Schema.Array(Schema.String),
      }),
    ),
    collectExpiries: CountedSchema,
  }),
  recoveries: Schema.Struct({
    byCause: Schema.Array(
      Schema.Struct({
        cause: ParkCause,
        action: RecoveryAction,
        count: Schema.Int,
        runs: Schema.Array(Schema.String),
        recovered: Schema.Int,
        toRecover: Schema.NullOr(Schema.Finite),
        falseRecoveries: Schema.optionalKey(Schema.Int),
        escalations: Schema.optionalKey(Schema.Int),
        healMs: Schema.optionalKey(Schema.Finite),
      }),
    ),
  }),
  peakContext: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      tokens: Schema.NullOr(Schema.Finite),
      agent: Schema.NullOr(Schema.String),
    }),
  ),
});

export const ReportSchema = Schema.Struct({
  since: Schema.NullOr(Schema.String),
  total: Schema.Int,
  runs: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      workflow: Schema.String,
      parent: Schema.NullOr(Schema.String),
      project: Schema.String,
      created: Schema.String,
      status: ReportRunStatus,
      closes: Schema.Array(Schema.Int),
      goal: Schema.optionalKey(Schema.String),
      mr: Schema.NullOr(Schema.String),
      merged: Schema.Boolean,
      questions: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          answer: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
  workflows: Schema.Array(WorkflowTallySchema),
  failed: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      workflow: Schema.String,
      reason: Schema.String,
    }),
  ),
  completed: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      workflow: Schema.String,
      value: Schema.String,
      mr: Schema.NullOr(Schema.String),
    }),
  ),
  stopped: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      workflow: Schema.String,
    }),
  ),
  measures: MeasuresSchema,
});
