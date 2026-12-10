// WARNING: a Machine that could not be searched is named, never read as having nothing; two routes to one Machine are searched once.
import { Cause, Data, Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Artefact, ArtefactKey, ownerOf } from "./artefact-model";
import type { ArtefactMatches, ArtefactSearch } from "./artefact-model";
import { HostRefused } from "./board-model";

export class Away extends Data.TaggedError("Away")<{
  readonly state: "unreachable" | "unsupported";
  readonly reason: string;
}> {}

export class AmbiguousRun extends Data.TaggedError("AmbiguousRun")<{
  readonly run: string;
  readonly candidates: ReadonlyArray<{ readonly installation: string; readonly machine: string }>;
}> {
  get message() {
    return `Run ${this.run} is on ${Arr.join(
      Arr.map(this.candidates, (one) => `${one.machine} (${one.installation})`),
      " and ",
    )}; name it as <installation>:${this.run} or <machine>:${this.run}`;
  }
}

export interface SearchDoor {
  readonly installation: string;
  readonly search: (asked: ArtefactSearch) => Effect.Effect<ArtefactMatches, Away>;
  readonly has: (run: string) => Effect.Effect<boolean, Away>;
}

export interface SearchSource<R> {
  readonly machine: string;
  readonly reach: Effect.Effect<SearchDoor, Away, R>;
}

export const FlockSearch = Schema.Struct({
  query: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  projects: Schema.optional(Schema.Boolean),
  kind: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  unseen: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Int),
});
export type FlockSearch = typeof FlockSearch.Type;

export const MachineSearched = Schema.Struct({
  installation: Schema.NullOr(Schema.String),
  machine: Schema.String,
  state: Schema.Literals(["searched", "unreachable", "unsupported"]),
  reason: Schema.NullOr(Schema.String),
  runs: Schema.Int,
  indexed: Schema.Int,
}).annotate({ identifier: "MachineSearched" });
export type MachineSearched = typeof MachineSearched.Type;

export const FoundArtefact = Schema.Struct({
  installation: Schema.String,
  machine: Schema.String,
  item: Artefact,
}).annotate({ identifier: "FoundArtefact" });

export const FlockArtefacts = Schema.Struct({
  items: Schema.Array(FoundArtefact),
  next: Schema.NullOr(Schema.String),
  machines: Schema.Array(MachineSearched),
  complete: Schema.Boolean,
});
export type FlockArtefacts = typeof FlockArtefacts.Type;

const Cursor = Schema.Record(Schema.String, Schema.Union([ArtefactKey, Schema.Literal("done")]));
const CursorText = Schema.fromJsonString(Cursor);
const readCursor = (cursor: string | undefined) =>
  Schema.decodeEffect(CursorText)(
    cursor === undefined ? "{}" : Buffer.from(cursor, "base64url").toString(),
  ).pipe(
    Effect.mapError(() => new HostRefused({ reason: "That search cursor is not one Collie gave" })),
  );

// WARNING: a stable sort keeps each installation's own page order, which the cursor relies on.
const before = (
  a: { readonly installation: string; readonly item: Artefact },
  b: { readonly installation: string; readonly item: Artefact },
) =>
  Str.localeCompare(a.item.detectedAt)(b.item.detectedAt) ||
  Str.localeCompare(b.installation)(a.installation);

const bounded = <A, R>(effect: Effect.Effect<A, Away, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () =>
        Effect.fail(new Away({ state: "unreachable", reason: "its host did not answer in time" })),
    }),
  );

const reachAll = <R>(sources: ReadonlyArray<SearchSource<R>>) =>
  Effect.gen(function* () {
    const reached = yield* Effect.forEach(
      sources,
      (source) =>
        source.reach.pipe(
          bounded,
          Effect.result,
          Effect.map((result) => ({ machine: source.machine, result })),
        ),
      { concurrency: 4 },
    );
    const machines: Array<MachineSearched> = [];
    const doors: Array<{ readonly machine: string; readonly door: SearchDoor }> = [];
    for (const { machine, result } of reached) {
      if (result._tag === "Failure") {
        machines.push({
          installation: null,
          machine,
          state: result.failure.state,
          reason: result.failure.reason,
          runs: 0,
          indexed: 0,
        });
        continue;
      }
      if (Arr.some(doors, (one) => one.door.installation === result.success.installation)) {
        continue;
      }
      doors.push({ machine, door: result.success });
    }
    return { machines, doors };
  });

const named = (
  doors: ReadonlyArray<{ readonly machine: string; readonly door: SearchDoor }>,
  asked: string | undefined,
) => {
  const separator = asked === undefined ? -1 : Option.getOrElse(Str.indexOf(":")(asked), () => -1);
  const qualifier = separator < 0 ? undefined : Str.slice(0, separator)(asked!);
  return {
    qualified: qualifier !== undefined,
    run: separator < 0 ? asked : Str.slice(separator + 1)(asked!),
    doors:
      qualifier === undefined
        ? doors
        : Arr.filter(
            doors,
            (one) => one.door.installation === qualifier || one.machine === qualifier,
          ),
  };
};

export const runOwner = Effect.fn("ArtefactSearch.owner")(function* <R>(
  sources: ReadonlyArray<SearchSource<R>>,
  asked: string,
) {
  const { machines, doors } = yield* reachAll(sources);
  const { qualified, run, doors: searched } = named(doors, asked);
  const located = yield* Effect.forEach(
    searched,
    (one) =>
      bounded(one.door.has(run!)).pipe(
        Effect.result,
        Effect.map((result) => ({ ...one, result })),
      ),
    { concurrency: 4 },
  );
  const unread = [
    ...Arr.flatMap(machines, (one) =>
      one.reason === null ? [] : [`${one.machine}: ${one.reason}`],
    ),
    ...Arr.flatMap(located, (one) =>
      one.result._tag === "Failure" ? [`${one.machine}: ${one.result.failure.reason}`] : [],
    ),
  ];
  const holding = Arr.filter(located, (one) => one.result._tag === "Success" && one.result.success);
  if (holding.length > 1) {
    return yield* new AmbiguousRun({
      run: run!,
      candidates: Arr.map(holding, (one) => ({
        installation: one.door.installation,
        machine: one.machine,
      })),
    });
  }
  const [owner] = holding;
  if (owner === undefined) {
    return yield* new HostRefused({
      reason: `Run ${asked} was not found; ${Arr.join(unread, "; ")}`,
    });
  }
  if (!qualified && unread.length > 0) {
    return yield* new HostRefused({
      reason: `Other Machines could not be checked; name the Run as ${owner.door.installation}:${asked}`,
    });
  }
  return { machine: owner.machine, run: run! };
});

export const searchFlock = Effect.fn("ArtefactSearch.flock")(function* <R>(
  sources: ReadonlyArray<SearchSource<R>>,
  asked: FlockSearch,
) {
  const cursor = { ...(yield* readCursor(asked.cursor)) };
  const limit = Math.min(Math.max(asked.limit ?? 50, 1), 200);
  const { machines, doors } = yield* reachAll(sources);
  const { qualified, run, doors: byRun } = named(doors, asked.run);
  const { run: project, doors: searched } = named(byRun, asked.project);
  const query = Str.trim(asked.query ?? "");
  const pages = yield* Effect.forEach(
    searched,
    (one) => {
      const after = cursor[one.door.installation];
      return one.door
        .search({
          query: query === "" ? undefined : query,
          run,
          project,
          projects: asked.projects === true ? true : undefined,
          kind: asked.kind,
          role: asked.role,
          unseen: asked.unseen === true ? true : undefined,
          after: after === "done" ? undefined : after,
          limit,
          written: true,
        })
        .pipe(
          bounded,
          Effect.result,
          Effect.map((result) => ({ ...one, result })),
        );
    },
    { concurrency: 4 },
  );
  const merged: Array<{ installation: string; machine: string; item: Artefact }> = [];
  for (const page of pages) {
    const { installation } = page.door;
    if (page.result._tag === "Failure") {
      machines.push({
        installation,
        machine: page.machine,
        state: page.result.failure.state,
        reason: page.result.failure.reason,
        runs: 0,
        indexed: 0,
      });
      continue;
    }
    machines.push({
      installation,
      machine: page.machine,
      state: "searched",
      reason: null,
      ...page.result.success.coverage,
    });
    if (cursor[installation] !== "done") {
      merged.push(
        ...Arr.map(page.result.success.items, (item) => ({
          installation,
          machine: page.machine,
          item,
        })),
      );
    }
  }
  const holding = Arr.filter(
    pages,
    (page) =>
      page.result._tag === "Success" &&
      (page.result.success.items.length > 0 || page.result.success.coverage.runs > 0),
  );
  if (run !== undefined && !qualified && holding.length > 1) {
    return yield* new AmbiguousRun({
      run,
      candidates: Arr.map(holding, (one) => ({
        installation: one.door.installation,
        machine: one.machine,
      })),
    });
  }
  const taken = Arr.take(merged.sort(before), limit);
  for (const page of pages) {
    if (page.result._tag === "Failure" || cursor[page.door.installation] === "done") {
      continue;
    }
    const { installation } = page.door;
    const mine = Arr.filter(taken, (one) => one.installation === installation);
    const last = Option.getOrUndefined(Arr.last(mine));
    if (!page.result.success.more && mine.length === page.result.success.items.length) {
      cursor[installation] = "done";
    } else if (last !== undefined) {
      cursor[installation] = {
        detectedAt: last.item.detectedAt,
        run: ownerOf(last.item),
        id: last.item.id,
      };
    }
  }
  const order = new Map(Arr.map(sources, (source, index) => [source.machine, index]));
  machines.sort((a, b) => (order.get(a.machine) ?? 0) - (order.get(b.machine) ?? 0));
  const finished = Arr.every(searched, (one) => cursor[one.door.installation] === "done");
  return {
    items: taken,
    next: finished
      ? null
      : Buffer.from(yield* Schema.encodeEffect(CursorText)(cursor).pipe(Effect.orDie)).toString(
          "base64url",
        ),
    machines,
    complete: Arr.every(machines, (one) => one.state === "searched" && one.indexed === one.runs),
  } satisfies FlockArtefacts;
});

const UPGRADE = "Upgrade this Machine's Collie host to search Artefacts";

export const awayFrom = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }
      const said = Cause.pretty(cause);
      return Effect.fail(
        Str.includes("Unknown request tag")(said)
          ? new Away({ state: "unsupported", reason: UPGRADE })
          : new Away({ state: "unreachable", reason: Str.split(Str.trim(said), "\n")[0] }),
      );
    }),
  );

export const searchDoorOf = <E1, E2, E3>(client: {
  readonly identity: () => Effect.Effect<{ readonly installation?: string }, E1>;
  readonly artefactSearch: (asked: ArtefactSearch) => Effect.Effect<ArtefactMatches, E2>;
  readonly run: (asked: { readonly runId: string }) => Effect.Effect<unknown, E3>;
}) =>
  awayFrom(client.identity()).pipe(
    Effect.flatMap(({ installation }) =>
      installation === undefined
        ? Effect.fail(new Away({ state: "unsupported", reason: UPGRADE }))
        : Effect.succeed({
            installation,
            search: (asked: ArtefactSearch) => awayFrom(client.artefactSearch(asked)),
            has: (run: string) =>
              awayFrom(client.run({ runId: run })).pipe(Effect.map((view) => view !== null)),
          }),
    ),
  );
