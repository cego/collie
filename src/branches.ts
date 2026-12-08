import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Queue,
  Result,
  Schema,
  Stream,
  flow,
} from "effect";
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

type ReadNeeds = Effect.Services<ReturnType<typeof readBranch>>;

export interface BranchReader {
  readonly fingerprint: (
    run: BranchRun,
  ) => Effect.Effect<string | null, never, ReadNeeds | FileSystem.FileSystem>;
  readonly read: (run: BranchRun) => ReturnType<typeof readBranch>;
}

export const stamp = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map(
      (info) =>
        `${Option.getOrElse(info.ino, () => 0n)}:${Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() })}:${info.size}`,
    ),
    Effect.orElseSucceed(() => "-"),
  );

export const gitBranches = () => {
  const dirs = new Map<string, { readonly own: string; readonly common: string }>();
  const gitDirs = Effect.fn("Branches.gitDirs")(function* (cwd: string) {
    const known = dirs.get(cwd);
    if (known !== undefined) {
      return known;
    }
    const asked = yield* shell(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      cwd,
    );
    const [own, common = ""] = Str.split(Str.trim(asked.stdout), "\n");
    if (asked.code !== 0 || own === "" || common === "") {
      return null;
    }
    const found = { own, common };
    dirs.set(cwd, found);
    return found;
  });
  const packed = new Map<string, { readonly at: string; readonly refs: Map<string, string> }>();
  const packedRefs = Effect.fn("Branches.packedRefs")(function* (
    fs: FileSystem.FileSystem,
    common: string,
  ) {
    const file = `${common}/packed-refs`;
    const at = yield* stamp(fs, file);
    const known = packed.get(common);
    if (known?.at === at) {
      return known.refs;
    }
    const text =
      at === "-" ? "" : yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    const refs = new Map<string, string>();
    for (const line of Str.split(text, "\n")) {
      const [sha, ref = ""] = Str.split(line, " ");
      if (ref !== "" && !Str.startsWith("#")(sha) && !Str.startsWith("^")(sha)) {
        refs.set(ref, sha);
      }
    }
    packed.set(common, { at, refs });
    return refs;
  });
  const reader: BranchReader = {
    read: readBranch,
    fingerprint: (run) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const at = yield* gitDirs(run.cwd);
        if (at === null) {
          return null;
        }
        const own = yield* Effect.forEach([`${at.own}/HEAD`, `${at.own}/index`], (file) =>
          stamp(fs, file),
        );
        if (run.branch === null) {
          return Arr.join([run.dir, run.state, ...own], "|");
        }
        const refs = [`refs/heads/${run.branch}`, `refs/remotes/origin/${run.branch}`];
        const packedNow = yield* packedRefs(fs, at.common);
        const stamps = yield* Effect.forEach(refs, (ref) =>
          stamp(fs, `${at.common}/${ref}`).pipe(
            Effect.map((loose) => (loose === "-" ? (packedNow.get(ref) ?? "-") : loose)),
          ),
        );
        return Arr.join([run.dir, run.state, ...own, ...stamps], "|");
      }).pipe(Effect.orElseSucceed(() => null)),
  };
  return reader;
};
