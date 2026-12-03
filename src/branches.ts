import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Context, Effect, Layer, Option, Queue, Result, Schema, Stream, flow } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { readFinalCard } from "./cards";
import { projectHere, shell } from "./mr";
import { branchMovement } from "./recovery";
import { FactWrites, named } from "./store-writes";

export const Branch = Schema.Struct({
  head: Schema.NullOr(Schema.String),
  // WARNING: a bare or legacy merge request reference resolves against this project.
  project: Schema.NullOr(Schema.String),
  movement: Schema.NullOr(
    Schema.Struct({ finished: Schema.String, said: Schema.NullOr(Schema.String) }),
  ),
});
export type Branch = typeof Branch.Type;

const BranchJson = Schema.fromJsonString(Branch);
const encodeBranch = flow(Schema.encodeResult(BranchJson), Result.getOrThrow);
const decodeBranch = Schema.decodeUnknownOption(BranchJson);

export const branchKey = (cwd: string, branch: string | null) => `${cwd}\0${branch ?? ""}`;

export interface BranchRun {
  readonly cwd: string;
  readonly dir: string;
  readonly branch: string | null;
  readonly state: string;
}

export interface BranchesApi {
  readonly all: Effect.Effect<ReadonlyMap<string, Branch>>;
  // WARNING: a write that moves nothing invalidates nothing.
  readonly put: (rows: ReadonlyMap<string, Branch>) => Effect.Effect<void>;
  readonly want: (run: BranchRun) => Effect.Effect<void>;
  readonly wanted: Effect.Effect<ReadonlyArray<BranchRun>>;
  readonly wants: Stream.Stream<void>;
}

export class Branches extends Context.Service<Branches, BranchesApi>()("collie/Branches") {}

export const BRANCHES = "collie/branches";

export const branchesLayer = Layer.effect(Branches)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    const toldFacts = Option.getOrUndefined(yield* Effect.serviceOption(FactWrites));
    const all = sql<{ readonly key: string; readonly row: string }>`
      SELECT key, row FROM collie_branches
    `.pipe(
      Effect.map(
        (rows) =>
          new Map(
            Arr.flatMap(rows, (one) =>
              Option.match(decodeBranch(one.row), {
                onNone: () => [],
                onSome: (row) => [[one.key, row] as const],
              }),
            ),
          ),
      ),
      Effect.orDie,
    );
    let asked = new Map<string, BranchRun>();
    const wants = yield* Queue.sliding<void>(1);
    return {
      all,
      want: (run) =>
        Effect.sync(() => {
          asked.set(branchKey(run.cwd, run.branch), run);
          Queue.offerUnsafe(wants, undefined);
        }),
      wants: Stream.fromQueue(wants),
      wanted: Effect.sync(() => {
        const taken = [...asked.values()];
        asked = new Map();
        return taken;
      }),
      put: (rows) =>
        Effect.gen(function* () {
          if (rows.size === 0) {
            return;
          }
          const known = yield* all;
          const moved = Arr.filter([...rows], ([key, row]) => {
            const was = known.get(key);
            return was === undefined || encodeBranch(was) !== encodeBranch(row);
          });
          if (moved.length === 0) {
            return;
          }
          yield* sql
            .withTransaction(
              Effect.forEach(
                moved,
                ([key, row]) => sql`
                  INSERT INTO collie_branches (key, row) VALUES (${key}, ${encodeBranch(row)})
                  ON CONFLICT (key) DO UPDATE SET row = excluded.row
                `,
                { discard: true },
              ),
            )
            .pipe(Effect.orDie);
          yield* reactivity.invalidate([BRANCHES]);
          toldFacts?.(Arr.map(moved, ([key]) => named.branch(key)));
        }),
    } satisfies BranchesApi;
  }),
);

export const readBranch = Effect.fn("Branches.read")(function* (run: BranchRun) {
  const project = yield* projectHere(run.cwd, shell);
  if (run.branch === null) {
    return { head: null, project, movement: null } satisfies Branch;
  }
  const read = yield* shell(
    "git",
    ["rev-parse", "--verify", "--quiet", `${run.branch}^{commit}`],
    run.cwd,
  );
  const sha = Str.trim(read.stdout);
  const final = yield* readFinalCard(run.dir).pipe(Effect.orElseSucceed(() => Option.none()));
  const finished = Option.match(final, {
    onNone: () => "",
    onSome: (card) => card.revision.head_sha,
  });
  return {
    head: read.code === 0 && sha !== "" ? sha : null,
    project,
    movement:
      finished === ""
        ? null
        : { finished, said: yield* branchMovement(run).pipe(Effect.orElseSucceed(() => null)) },
  } satisfies Branch;
});
