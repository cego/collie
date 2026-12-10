// WARNING: report contents and forge reads stay off the board; this is read when a Task is opened.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Result, Schema } from "effect";
import { taskMrs, wordsOf } from "./board";
import { launchesOf } from "./launches";
import { reviewedMr } from "./merges";
import type { Mutable } from "effect/Types";
import type { Launched } from "./launches";
import { FINDINGS_FILE, REVIEW_FILE } from "./output";
import { newestFirst } from "./runs";
import type { RunFacts } from "./runs";
import { readTask } from "./task";
import type { ReviewFinding, TaskChangesRead } from "./task-context-model";
import { journalBegan, lastPush, pushedBy, readPushes } from "./pushes";
import { readAhead, RunRecords, runOfDir } from "./run-records";
import type { Push } from "./pushes";
import { epochMs } from "./time";

const Stamped = Schema.Array(
  Schema.Struct({
    status: Schema.optional(Schema.String),
    head: Schema.optional(Schema.String),
    severity: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    file: Schema.optional(Schema.String),
    line: Schema.optional(Schema.Finite),
    end: Schema.optional(Schema.Finite),
    side: Schema.optional(Schema.Literals(["old", "new"])),
    quote: Schema.optional(Schema.String),
  }),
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

// WARNING: a finding opens in the reader only where its reviewer placed it on a known revision.
const locatedOf = (findings: typeof Stamped.Type, revision: string | null) =>
  Arr.filterMap(findings, (one) => {
    const head = one.head || revision;
    if (!one.file || one.line === undefined || !head) {
      return Result.failVoid;
    }
    const shown: Mutable<ReviewFinding> = {
      severity: one.severity ?? "",
      title: one.title ?? "",
      file: one.file,
      line: one.line,
      detail: null,
      head,
    };
    if (one.end !== undefined) {
      shown.end = one.end;
    }
    if (one.side !== undefined) {
      shown.side = one.side;
    }
    if (one.quote !== undefined) {
      shown.quote = one.quote;
    }
    return Result.succeed(shown);
  });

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
  const reviewed = reviewedMr(run) ?? null;
  const base = { installation, run: run.id, workflow: run.workflow, change, reviewed };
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
        located: locatedOf(stamped, recordedHead || null),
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
        located: [],
      }),
      onSuccess: (report) => {
        const findings = report.findings ?? [];
        const revision = headOf(findings) ?? (at === written.length - 1 ? recordedHead : null);
        return {
          ...base,
          source: launch.operation,
          agent: launch.agent,
          synthesis: SYNTHESIS.test(launch.operation),
          revision,
          located: locatedOf(findings, revision || null),
          verdict: report.verdict,
          findings: findings.length,
          open: openOf(findings),
          unavailable: null,
        };
      },
    }),
  );
});

// WARNING: `pushed` is who pushed to which merge request, from collie_run_mrs; `pushes` is a pusher's history and only another Run's latest push.
export interface PushLedger {
  readonly pushed: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pushes: ReadonlyMap<string, ReadonlyArray<Push>>;
  readonly began: number | null;
}

const NO_LEDGER: PushLedger = { pushed: new Map(), pushes: new Map(), began: null };

const pushedTo = (ledger: PushLedger, run: RunFacts, id: string) =>
  ledger.pushed.get(run.id)?.has(id) ?? false;

const pushesTo = (ledger: PushLedger, run: RunFacts, id: string) =>
  pushedTo(ledger, run, id)
    ? Arr.filter(ledger.pushes.get(run.id) ?? [], (line) => line.mr === id)
    : [];

const headsOf = (lines: ReadonlyArray<Push>) =>
  Arr.map(lines, (line) => ({ head: line.head, at: line.at }));

const pushedDid = (lines: ReadonlyArray<Push>) =>
  Arr.some(lines, (line) => line.opened) ? ("opened" as const) : ("pushed" as const);

const didOf = (ledger: PushLedger, run: RunFacts, id: string, opened: boolean) => {
  const lines = ledger.pushes.get(run.id) ?? [];
  if (pushedTo(ledger, run, id)) {
    const mine = pushesTo(ledger, run, id);
    return { did: pushedDid(mine), heads: headsOf(mine) } as const;
  }
  // WARNING: the legacy merge-request record also covers updates to existing merge requests.
  if (lines.length === 0 && opened) {
    return { did: "opened" } as const;
  }
  if (lines.length === 0 && ledger.began !== null && epochMs(run.created) < ledger.began) {
    return { did: "not-recorded" } as const;
  }
  return { did: "none" } as const;
};

export const taskChangesOf = Effect.fn("TaskChanges.of")(function* (
  installation: string,
  runs: ReadonlyArray<RunFacts>,
  ledger: PushLedger = NO_LEDGER,
) {
  const { entries, unresolved } = yield* taskMrs(runs);
  const qualified = (run: RunFacts, said: string) => ({
    installation,
    run: run.id,
    workflow: run.workflow,
    relation: said === run.mr ? ("opened" as const) : ("targeted" as const),
    said,
  });
  const pushersOf = (id: string, listed: ReadonlyArray<RunFacts>) =>
    Arr.flatMap(runs, (run) => {
      if (listed.includes(run) || !pushedTo(ledger, run, id)) {
        return [];
      }
      const mine = pushesTo(ledger, run, id);
      return [
        {
          installation,
          run: run.id,
          workflow: run.workflow,
          did: pushedDid(mine),
          heads: headsOf(mine),
        },
      ];
    });
  const known = new Set(Arr.map(entries, (one) => one.id));
  const pushedOnly = new Map<string, string>();
  for (const run of runs) {
    for (const id of ledger.pushed.get(run.id) ?? []) {
      if (!known.has(id)) {
        const said = Arr.findFirst(pushesTo(ledger, run, id), (line) => line.url !== null);
        const url = Option.isSome(said) ? said.value.url : null;
        if (url !== null || !pushedOnly.has(id)) {
          pushedOnly.set(id, url ?? id);
        }
      }
    }
  }
  // WARNING: a reviewer reads the diff its Run targets, so a report belongs to the targeted change first.
  const changeOf = new Map<string, string>();
  for (const one of entries) {
    for (const [at, run] of one.runs.entries()) {
      if (one.said[at] !== run.mr || !changeOf.has(run.id)) {
        changeOf.set(run.id, one.id);
      }
    }
  }
  const launches = yield* launchesOf(Arr.map(runs, (run) => run.id));
  const reviews = yield* Effect.forEach(newestFirst(runs), (run) =>
    reportsOf(installation, run, launches.get(run.id) ?? [], changeOf.get(run.id) ?? null),
  );
  const withPushers = (id: string, listed: ReadonlyArray<RunFacts>) => {
    const pushers = pushersOf(id, listed);
    return pushers.length === 0 ? {} : { pushers };
  };
  return {
    changes: [
      ...Arr.map(entries, (one) => ({
        id: one.id,
        label: one.label,
        url: one.url,
        runs: Arr.map(one.runs, (run, at) => {
          const said = one.said[at]!;
          return { ...qualified(run, said), ...didOf(ledger, run, one.id, said === run.mr) };
        }),
        ...withPushers(one.id, one.runs),
      })),
      ...Arr.map([...pushedOnly], ([id, said]) => {
        const { label, url } = wordsOf(id, said);
        return { id, label, url, runs: [], ...withPushers(id, []) };
      }),
    ],
    unresolved: Arr.map(unresolved, ({ run, mr }) => qualified(run, mr)),
    reviews: Arr.flatten(reviews),
  };
});

type Heads = NonNullable<TaskChangesRead["changes"][number]["runs"][number]["heads"]>;

const shortHeads = (heads: Heads) =>
  Arr.join(
    Arr.map(heads, (one) => Str.slice(0, 7)(one.head)),
    ", ",
  );

const runLine = (one: TaskChangesRead["changes"][number]["runs"][number]) => {
  const run = `  - ${one.workflow} ${one.run}`;
  const mr = `(${one.said})`;
  const heads = one.heads ?? [];
  switch (one.did) {
    case "opened":
      return `${run} opened it ${mr}${heads.length > 0 ? `; pushed ${shortHeads(heads)}` : ""}`;
    case "pushed":
      return `${run} pushed it ${mr}: ${shortHeads(heads)}`;
    case "none":
      return `${run} ${mr}; no change`;
    case "not-recorded":
      return `${run} ${mr}; pushes not recorded`;
    default:
      return `${run} ${one.relation} it ${mr}`;
  }
};

const reportLine = (one: TaskChangesRead["reviews"][number]) =>
  `- ${one.workflow} ${one.run} ${one.source}${one.synthesis ? " (synthesis)" : ""}: ${
    one.unavailable === null
      ? `${one.verdict ?? "no verdict"}, ${one.findings} finding(s), ${one.open} open`
      : `unreadable (${one.unavailable})`
  }; ${one.revision === null ? "revision not recorded" : `at ${one.revision}`}; ${one.change ?? "no merge request"}`;

export const taskChangesText = (task: string, read: TaskChangesRead | null) =>
  read === null
    ? `No Task "${task}" here.`
    : Arr.join(
        [
          "Merge requests:",
          ...(read.changes.length === 0 ? ["- (none recorded)"] : []),
          ...Arr.flatMap(read.changes, (change) => [
            `- ${change.id}${change.url === null ? "" : ` ${change.url}`}`,
            ...Arr.map(change.runs, runLine),
            ...Arr.map(
              change.pushers ?? [],
              (one) => `  - ${one.workflow} ${one.run} ${one.did} it: ${shortHeads(one.heads)}`,
            ),
          ]),
          ...Arr.map(
            read.unresolved,
            (one) => `- ${one.said} on ${one.workflow} ${one.run}: its repository is not recorded`,
          ),
          "",
          "Reviews:",
          ...(read.reviews.length === 0
            ? ["- (none recorded)"]
            : Arr.map(read.reviews, reportLine)),
          ...(read.unreadable === null
            ? []
            : ["", `Some Runs could not be read: ${read.unreadable}`]),
        ],
        "\n",
      );

export const readTaskChanges = Effect.fn("TaskChanges.read")(function* (input: {
  readonly installation: string;
  readonly runs: Effect.Effect<ReadonlyArray<RunFacts>>;
  readonly task: string;
}) {
  const task = yield* readTask(input.task).pipe(Effect.orElseSucceed(() => null));
  if (task === null) {
    return null;
  }
  const runs = yield* input.runs;
  const records = yield* RunRecords;
  const recorded = yield* pushedBy(Arr.map(runs, (run) => runOfDir(run.dir)));
  const pushed = new Map(
    Arr.flatMap(runs, (run) => {
      const mrs = recorded.get(runOfDir(run.dir));
      return mrs === undefined ? [] : [[run.id, mrs] as const];
    }),
  );
  const pushers = Arr.filter(runs, (run) => pushed.has(run.id));
  const others = Arr.filter(runs, (run) => !pushed.has(run.id));
  const aheadOf = (some: ReadonlyArray<RunFacts>) =>
    readAhead(
      records,
      Arr.map(some, (run) => runOfDir(run.dir)),
    );
  const histories = yield* Effect.forEach(pushers, (run) =>
    Effect.map(readPushes(run.dir), (lines) => [run.id, lines] as const),
  ).pipe(Effect.provideService(RunRecords, aheadOf(pushers)));
  const lasts = yield* Effect.forEach(others, (run) =>
    Effect.map(lastPush(run.dir), (line) => [run.id, Option.toArray(line)] as const),
  ).pipe(Effect.provideService(RunRecords, aheadOf(others)));
  const pushes = new Map([...histories, ...lasts]);
  return {
    task: task.id,
    ...(yield* taskChangesOf(input.installation, runs, {
      pushed,
      pushes,
      began: yield* journalBegan,
    })),
    unreadable: null,
  } satisfies TaskChangesRead;
});
