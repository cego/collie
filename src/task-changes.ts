// WARNING: report contents and forge reads stay off the board; this is read when a Task is opened.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Schema } from "effect";
import { taskMrs } from "./board";
import type { PluginEnv } from "./env";
import { launchesOf } from "./launches";
import type { Launched } from "./launches";
import { mrOf } from "./merges";
import { runViews } from "./lifecycle";
import { FINDINGS_FILE, REVIEW_FILE } from "./output";
import { factsOfView, newestFirst } from "./runs";
import type { RunFacts } from "./runs";
import { readTask } from "./task";
import type { TaskChangesRead } from "./task-context-model";

const Stamped = Schema.Array(
  Schema.Struct({ status: Schema.optional(Schema.String), head: Schema.optional(Schema.String) }),
);
const decodeReport = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ verdict: Schema.String, findings: Schema.optional(Stamped) }),
  ),
);
const decodeStamped = Schema.decodeUnknownEffect(Schema.fromJsonString(Stamped));

const SYNTHESIS = /synthesize(-\d+)?$/;

// WARNING: a revision is one the report recorded itself; a current MR head is never borrowed.
const headOf = (findings: typeof Stamped.Type) => {
  const heads = new Set(
    Arr.filter(
      Arr.map(findings, (one) => one.head ?? ""),
      Str.isNonEmpty,
    ),
  );
  return heads.size === 1 ? [...heads][0]! : null;
};

const openOf = (findings: typeof Stamped.Type) =>
  Arr.filter(findings, (one) => one.status !== "fixed" && one.status !== "obsolete").length;

const lastPerOutput = (launches: ReadonlyArray<Launched>) => {
  const byOutput = new Map<string, Launched>();
  for (const one of launches) {
    if (one.role === "reviewer") {
      byOutput.delete(one.output);
      byOutput.set(one.output, one);
    }
  }
  return [...byOutput.values()];
};

const reportsOf = Effect.fn("TaskChanges.reportsOf")(function* (
  installation: string,
  run: RunFacts,
  launches: ReadonlyArray<Launched>,
  change: string | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const read = (path: string) =>
    fs.readFileString(path).pipe(
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none<string>()),
    );
  const recorded = Option.getOrNull(yield* read(`${run.dir}/${FINDINGS_FILE}`));
  const stamped =
    recorded === null ? [] : yield* decodeStamped(recorded).pipe(Effect.orElseSucceed(() => []));
  const recordedHead =
    Str.trim(Option.getOrElse(yield* read(`${run.dir}/review-head`), () => "")) || headOf(stamped);
  const base = { installation, run: run.id, workflow: run.workflow, change };
  const written = Arr.filter(
    yield* Effect.forEach(lastPerOutput(launches), (launch) =>
      Effect.map(read(launch.output), (text) => ({ launch, text })),
    ),
    (one) => Option.isSome(one.text),
  );
  if (written.length === 0) {
    if (!(yield* fs.exists(`${run.dir}/${REVIEW_FILE}`).pipe(Effect.orElseSucceed(() => false)))) {
      return [];
    }
    return [
      {
        ...base,
        source: "review",
        agent: null,
        synthesis: false,
        revision: recordedHead,
        verdict: null,
        findings: stamped.length,
        open: openOf(stamped),
        unavailable: null,
      },
    ];
  }
  return yield* Effect.forEach(written, ({ launch, text }, at) =>
    Effect.match(decodeReport(Option.getOrThrow(text)), {
      onFailure: (cause) => ({
        ...base,
        source: launch.operation,
        agent: launch.agent,
        synthesis: SYNTHESIS.test(launch.operation),
        revision: null,
        verdict: null,
        findings: 0,
        open: 0,
        unavailable: Str.split(String(cause), "\n")[0] ?? "unreadable",
      }),
      onSuccess: (report) => {
        const findings = report.findings ?? [];
        return {
          ...base,
          source: launch.operation,
          agent: launch.agent,
          synthesis: SYNTHESIS.test(launch.operation),
          revision: headOf(findings) ?? (at === written.length - 1 ? recordedHead : null),
          verdict: report.verdict,
          findings: findings.length,
          open: openOf(findings),
          unavailable: null,
        };
      },
    }),
  );
});

export const taskChangesOf = Effect.fn("TaskChanges.of")(function* (
  installation: string,
  runs: ReadonlyArray<RunFacts>,
) {
  const { entries, unresolved } = yield* taskMrs(runs);
  const qualified = (run: RunFacts, said: string) => ({
    installation,
    run: run.id,
    workflow: run.workflow,
    relation: run.mr === null ? ("targeted" as const) : ("opened" as const),
    said,
  });
  const changeOf = new Map(
    Arr.flatMap(entries, (one) => Arr.map(one.runs, (run) => [run.id, one.id] as const)),
  );
  const launches = yield* launchesOf(Arr.map(runs, (run) => run.id));
  const reviews = yield* Effect.forEach(newestFirst(runs), (run) =>
    reportsOf(installation, run, launches.get(run.id) ?? [], changeOf.get(run.id) ?? null),
  );
  return {
    changes: Arr.map(entries, (one) => ({
      id: one.id,
      label: one.label,
      url: one.url,
      runs: Arr.map(one.runs, (run) => qualified(run, mrOf(run) ?? one.target)),
    })),
    unresolved: Arr.map(unresolved, ({ run, mr }) => qualified(run, mr)),
    reviews: Arr.flatten(reviews),
  };
});

export const readTaskChanges = Effect.fn("TaskChanges.read")(function* (input: {
  readonly env: PluginEnv;
  readonly installation: string;
  readonly task: string;
}) {
  const task = yield* readTask(input.task).pipe(Effect.orElseSucceed(() => null));
  if (task === null) {
    return null;
  }
  const listing = yield* runViews(input.env, { _tag: "task", task: input.task });
  const runs = Arr.map(listing.runs, (view) => factsOfView(input.env.stateDir, view));
  return {
    task: task.id,
    ...(yield* taskChangesOf(input.installation, runs)),
    unreadable: listing.unreadable,
  } satisfies TaskChangesRead;
});
