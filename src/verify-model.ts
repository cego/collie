import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Struct from "effect/Struct";

export const StepPlace = Schema.Union([
  Schema.Struct({ round: Schema.Int, of: Schema.NullOr(Schema.Int) }),
  Schema.Struct({ item: Schema.String, items: Schema.Array(Schema.String) }),
]);
export type StepPlace = typeof StepPlace.Type;

export const PASSES = [
  "gate",
  "rerun",
  "recheck",
  "fix",
  "baseline",
  "finish",
  "ci",
  "check",
] as const;
export const Pass = Schema.Literals(PASSES);
export type Pass = typeof Pass.Type;
export const FailedTestSchema = Schema.Struct({ file: Schema.String, name: Schema.String });
export type FailedTest = typeof FailedTestSchema.Type;
const SnapshotSchema = Schema.Struct({
  head_sha: Schema.String,
  fingerprint: Schema.String,
  unmeasured: Schema.optionalKey(Schema.String),
});
export type Snapshot = typeof SnapshotSchema.Type;

export const MOVED_CLASSES = ["tracked", "untracked", "lockfile"] as const;
export const MovedPathSchema = Schema.Struct({
  path: Schema.String,
  change: Schema.Literals(["added", "modified", "deleted", "type-changed"]),
  class: Schema.Literals(MOVED_CLASSES),
});
export type MovedPath = typeof MovedPathSchema.Type;

export const PrepareSchema = Schema.Struct({
  executable: Schema.String,
  argv: Schema.Array(Schema.String),
});
export type Prepare = typeof PrepareSchema.Type;

export const markRefused: (spec: {
  readonly ci?: string;
  readonly before_review?: boolean;
}) => string | undefined = (spec) =>
  spec.ci !== undefined && spec.before_review === true
    ? "a check left to CI cannot run before review: nobody runs it locally"
    : undefined;

// WARNING: argv is exact and whole: the wrapper is part of the check and nothing here is a shell string.
export const VerifySpecSchema = Schema.Struct({
  name: Schema.String,
  executable: Schema.String,
  argv: Schema.Array(Schema.String),
  cwd: Schema.String,
  // WARNING: a ci check is proved by its pipeline job; nobody runs it locally.
  ci: Schema.optionalKey(Schema.String),
  // WARNING: a detached checkout of its start tree, so edits in the Worktree cannot move it.
  isolated: Schema.optionalKey(Schema.Boolean),
  prepare: Schema.optionalKey(PrepareSchema),
  before_review: Schema.optionalKey(Schema.Boolean),
}).check(Schema.makeFilter(markRefused));
export type VerifySpec = Schema.Schema.Type<typeof VerifySpecSchema>;

export const IsolatedSchema = Schema.Struct({
  checkout: Schema.String,
  prepare: Schema.optionalKey(
    Schema.Struct({ ...PrepareSchema.fields, exit: Schema.Int, seconds: Schema.Finite }),
  ),
});

export const VerificationSchema = Schema.Struct({
  id: Schema.String,
  run: Schema.String,
  name: Schema.String,
  executable: Schema.String,
  asked: Schema.optionalKey(Schema.String),
  argv: Schema.Array(Schema.String),
  cwd: Schema.String,
  start: SnapshotSchema,
  end: SnapshotSchema,
  exit: Schema.Int,
  seconds: Schema.Finite,
  tail: Schema.Struct({ stdout: Schema.String, stderr: Schema.String }),
  // WARNING: fail is how a bug is proved: a regression test failing before its fix is evidence, not a failure.
  expect: Schema.Literals(["pass", "fail"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("pass" as const)),
  ),
  result: Schema.Literals(["pass", "fail", "unstable"]),
  moved: Schema.optionalKey(Schema.Array(MovedPathSchema)),
  at: Schema.String,
  // WARNING: an agent may collect proof; only Collie runs an approved spec.
  by: Schema.Literals(["agent", "collie"]),
  step: Schema.optional(Schema.String),
  place: Schema.optional(Schema.NullOr(StepPlace)),
  pass: Schema.optionalKey(Pass),
  round: Schema.optionalKey(Schema.Int),
  answered: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        by: Schema.Literals(["agent", "collie"]),
        pass: Schema.optionalKey(Pass),
        round: Schema.optionalKey(Schema.Int),
      }),
    ),
  ),
  log: Schema.optionalKey(Schema.String),
  isolated: Schema.optionalKey(IsolatedSchema),
  stage: Schema.optionalKey(Schema.Literals(["prepare", "lost"])),
  // WARNING: absent on records from before environments were kept; such a record is never reused.
  environment: Schema.optionalKey(Schema.String),
  failed: Schema.optionalKey(Schema.Array(FailedTestSchema)),
  test: Schema.optionalKey(FailedTestSchema),
  own: Schema.optionalKey(Schema.Boolean),
  job: Schema.optionalKey(
    Schema.Struct({
      name: Schema.String,
      url: Schema.NullOr(Schema.String),
      merge: Schema.optionalKey(Schema.String),
      flaked: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            file: Schema.NullOr(Schema.String),
            attempts: Schema.Int,
          }),
        ),
      ),
    }),
  ),
});
export type Verification = typeof VerificationSchema.Type;

const MOVED_SHOWN = 5;

export function movedLine(record: Pick<Verification, "id" | "moved">) {
  const moved = record.moved ?? [];
  if (moved.length === 0) {
    return "";
  }
  const named = Arr.join(
    Arr.map(moved.slice(0, MOVED_SHOWN), (one) => `${one.change} ${one.class} ${one.path}`),
    ", ",
  );
  const rest = moved.length - MOVED_SHOWN;
  return rest > 0
    ? `${named} and ${rest} more (all ${moved.length} in verification ${record.id})`
    : named;
}

const BRIEFED = ["name", "executable", "argv", "seconds", "result", "at", "by", "step"] as const;

export const ProofSchema = VerificationSchema.mapFields((fields) => ({
  ...Struct.pick(fields, BRIEFED),
  place: fields.place,
  tail: Schema.optionalKey(fields.tail),
}));
export type Proof = typeof ProofSchema.Type;

// WARNING: a merge patch drops nulls at every depth, so place is kept in the patch's target.
export const PROOF_SQL = `CASE WHEN journal = 'evidence/steering/verifications.jsonl' THEN
  CASE WHEN json_valid(line) THEN json_patch(
    CASE WHEN line -> '$.place' IS NULL THEN '{}' ELSE json_object('place', line -> '$.place') END,
    json_object(${Arr.join(
      Arr.map(BRIEFED, (name) => `'${name}', line -> '$.${name}'`),
      ", ",
    )}, 'tail', CASE WHEN line ->> '$.result' = 'fail' THEN line -> '$.tail' END))
  ELSE line END
END`;
export const VerifyEvent = Schema.Union([
  Schema.TaggedStruct("Started", { check: Schema.String }),
  Schema.TaggedStruct("Output", {
    stream: Schema.Literals(["stdout", "stderr"]),
    text: Schema.String,
  }),
  Schema.TaggedStruct("Result", {
    verification: VerificationSchema,
    ran: Schema.optionalKey(Schema.Boolean),
  }),
]);

export const isolatedHint = (record: Verification) =>
  record.result === "unstable" &&
  record.isolated === undefined &&
  Arr.some(record.moved ?? [], (one) => one.class !== "lockfile")
    ? "to verify while you edit, run it in an isolated checkout of this tree: collie verify --isolated [--prepare <command>] -- <command>"
    : "";
