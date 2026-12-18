// WARNING: activity is not a trigger: only a transition the board already read starts a turn.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { Effect, Path, Schema } from "effect";
import { appendJournal, readJournal } from "./journal";
import { runTitle } from "./naming";
import type { Finding } from "./output";
import { settled } from "./runs";
import type { RunFacts } from "./runs";
import { mrLabel } from "./board-model";
import type { Reopened, Significance, TaskView } from "./board-model";
import { readRepliesOf } from "./replies";

const SaidSchema = Schema.Struct({ at: Schema.String, key: Schema.String });
const SaidJson = Schema.fromJsonString(SaidSchema);

export interface Event {
  run: string;
  key: string;
  text: string;
  significance: Significance;
}

const WAKE_FINDINGS_CAP = 10;

export function rootsOf(runs: ReadonlyArray<Pick<RunFacts, "id" | "parent">>) {
  const parents = new Map(Arr.map(runs, (run) => [run.id, run.parent] as const));
  const roots = new Map<string, string>();
  for (const run of runs) {
    if (run.parent === null) {
      continue;
    }
    const seen = new Set<string>([run.id]);
    let cur = run.parent;
    while (true) {
      if (seen.has(cur)) {
        break;
      }
      seen.add(cur);
      const next = parents.get(cur);
      if (next === undefined || next === null) {
        break;
      }
      cur = next;
    }
    roots.set(run.id, cur);
  }
  return roots;
}

const formatFinding = (finding: Finding) => {
  const id = finding.id ?? "(no id)";
  const where =
    finding.file === undefined
      ? null
      : finding.line === undefined
        ? finding.file
        : `${finding.file}:${finding.line}`;
  return where === null
    ? `- ${id} (${finding.severity}): ${finding.title}`
    : `- ${id} (${finding.severity}) ${where} — ${finding.title}`;
};

const wakeMaterial = (
  run: RunFacts,
  findings: ReadonlyArray<Finding>,
  root: string | undefined,
) => {
  const lines: Array<string> = [];
  if (run.park?.cause !== undefined) {
    lines.push(`Park cause: ${run.park.cause}`);
  }
  if (root !== undefined) {
    lines.push(`Root Run: ${root}`);
  }
  if (findings.length === 0) {
    lines.push("Open findings: none.");
    return lines;
  }
  const shown = findings.slice(0, WAKE_FINDINGS_CAP);
  const more = findings.length - shown.length;
  lines.push(`Open findings (${findings.length}):`);
  for (const finding of shown) {
    lines.push(formatFinding(finding));
  }
  if (more > 0) {
    lines.push(`and ${more} more`);
  }
  return lines;
};

export function eventsIn(
  runs: ReadonlyArray<RunFacts>,
  drifting: ReadonlyMap<string, string> = new Map(),
  ready: ReadonlyMap<string, { at: string; sentence: string }> = new Map(),
  done: ReadonlyMap<string, Reopened> = new Map(),
  openFindings: ReadonlyMap<string, ReadonlyArray<Finding>> = new Map(),
  roots: ReadonlyMap<string, string> = rootsOf(runs),
) {
  return Arr.flatMap(runs, (run) => [
    ...reopenedOf(run, done),
    ...causesOf(run, drifting, ready, openFindings.get(run.id) ?? [], roots.get(run.id)).slice(
      0,
      1,
    ),
  ]);
}

// WARNING: includes events a more pressing one masks, so a masked event is not reported as gone.
export function holding(
  runs: ReadonlyArray<RunFacts>,
  drifting: ReadonlyMap<string, string> = new Map(),
  disposed: ReadonlySet<string> = new Set(),
  ready: ReadonlyMap<string, { at: string; sentence: string }> = new Map(),
  done: ReadonlyMap<string, Reopened> = new Map(),
) {
  return new Set(
    Arr.flatMap(runs, (run) =>
      Arr.map(
        [
          ...reopenedOf(run, done),
          ...Arr.filter(
            causesOf(run, drifting, ready),
            (event) =>
              !(disposed.has(run.id) && pipe_(event.key, Str.startsWith(`${run.id}:ended:`))),
          ),
        ],
        (event) => event.key,
      ),
    ),
  );
}

function reopenedOf(run: RunFacts, done: ReadonlyMap<string, Reopened>) {
  const finished = done.get(run.id);
  if (finished === undefined) {
    const returned: Array<Event> = [];
    return returned;
  }
  const told = finished.told === null ? "" : ` (“${finished.told}”)`;
  const returned: Array<Event> = [
    {
      run: run.id,
      key: `${run.id}:reopened:${finished.delivery}`,
      significance: "consequential",
      text: `Run ${run.id} (${runTitle(run)}): ${finished.agent} has finished what it was told after the Run ended${told}. What came of it?`,
    },
  ];
  return returned;
}

export const disputesIn = Effect.fn("Proactive.disputesIn")(function* (
  runs: ReadonlyArray<Pick<RunFacts, "id" | "dir">>,
) {
  const out: Array<Event> = [];
  if (runs.length === 0) {
    return out;
  }
  const byRun = yield* readRepliesOf(Arr.map(runs, (run) => run.id)).pipe(
    Effect.orElseSucceed(() => new Map()),
  );
  for (const run of runs) {
    for (const reply of byRun.get(run.id) ?? []) {
      if (reply.kind === "disputed") {
        out.push({
          run: run.id,
          key: `${run.id}:disputed:${reply.comment}`,
          significance: "consequential",
          text: `Run ${run.id} replied for you on ${mrLabel(reply.mr)}, disputing ${reply.comment}:\n${reply.body}\nShould it stand?`,
        });
      }
    }
  }
  return out;
});

function causesOf(
  run: RunFacts,
  drifting: ReadonlyMap<string, string>,
  ready: ReadonlyMap<string, { at: string; sentence: string }>,
  findings: ReadonlyArray<Finding> = [],
  root?: string,
) {
  const about = runTitle(run);
  const material =
    run.asking.length > 0 ||
    (run.state === "waiting" && run.asking.length === 0 && run.park?.kind !== "rechecks")
      ? wakeMaterial(run, findings, root)
      : [];
  const out: Array<Event> = Arr.map(run.asking, (asked) => ({
    run: run.id,
    key: `${run.id}:asking:${asked.name}`,
    significance: "decision",
    text: Arr.join(
      [
        `Run ${run.id} (${about}) is waiting on me (${asked.name}). What is it asking, and what turns on the answer?`,
        ...material,
      ],
      "\n",
    ),
  }));
  const drifted = drifting.get(run.id);
  if (drifted !== undefined && !settled(run)) {
    out.push({
      run: run.id,
      key: `${run.id}:drift:${drifted}`,
      significance: "decision",
      text: `Run ${run.id} (${about}) drifted from ${drifted} and Collie could not correct it. What is it doing instead, and should it be stopped or steered?`,
    });
  }
  if (run.state === "waiting" && run.asking.length === 0 && run.park?.kind !== "rechecks") {
    out.push({
      run: run.id,
      key: `${run.id}:parked:${run.note ?? ""}`,
      significance: "consequential",
      text: Arr.join(
        [
          `Run ${run.id} (${about}) parked its work${run.note === null ? "" : `: ${run.note}`}. What does it need, and from whom?`,
          ...material,
        ],
        "\n",
      ),
    });
  }
  const shippable = ready.get(run.id);
  if (shippable !== undefined) {
    out.push({
      run: run.id,
      key: `${run.id}:ready:${shippable.at}`,
      significance: "try-it",
      text: `Run ${run.id} (${about}): ${shippable.sentence}`,
    });
  }
  if (settled(run)) {
    out.push({
      run: run.id,
      key: `${run.id}:ended:${run.state}`,
      significance: "consequential",
      text: `Run ${run.id} (${about}) ended ${run.state}. What came of it, and is there anything left to do?`,
    });
  }
  return out;
}

export function idleAgain(views: ReadonlyArray<TaskView>, seen: Set<string>) {
  const idle = new Map<string, Reopened>();
  for (const view of views) {
    const reopened = view.reopened ?? null;
    if (reopened === null) {
      continue;
    }
    if (reopened.status === "working") {
      seen.add(reopened.delivery);
    } else if (reopened.status !== "blocked" && seen.delete(reopened.delivery)) {
      idle.set(view.run, reopened);
    }
  }
  return idle;
}

export const saidPath = Effect.fn("Proactive.saidPath")(function* (herdDir: string) {
  const path = yield* Path.Path;
  return path.join(herdDir, "proactive.jsonl");
});

export const readSaid = Effect.fn("Proactive.readSaid")(function* (herdDir: string) {
  const lines = yield* readJournal(yield* saidPath(herdDir), SaidJson).pipe(
    Effect.orElseSucceed(() => []),
  );
  return new Set(Arr.map(lines, (line) => line.key));
});

export const remember = Effect.fn("Proactive.remember")(function* (
  herdDir: string,
  key: string,
  at: string,
) {
  yield* appendJournal(yield* saidPath(herdDir), SaidJson, { at, key }).pipe(Effect.orDie);
});
