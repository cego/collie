import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { Effect, FileSystem, Option, Path, Result } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { HandOver, TaskView } from "./board-model";
import { escalationsFor, pendingFor } from "./proposals";
import type { ProposalLine } from "./proposals";
import type { RunFacts } from "./runs";
import type { Readiness } from "./task-context";
import { workSourceOf } from "./strategies";
import { parseDomain } from "./plan";
import { WORK_DOMAINS } from "./settings";
import { ticketNumber } from "./task-spec";
import type { SpecTicket } from "./task-spec";

export const HAND_OVER_WORKFLOW = "implement";

type Ticket = Pick<SpecTicket, "id" | "title" | "repo" | "criteria" | "text">;

export interface HandOverFacts {
  readonly spec: { readonly revision: number; readonly tickets: ReadonlyArray<Ticket> } | null;
  readonly challenges: number;
  readonly decisions: number;
  readonly started: string | null;
  readonly workspace?: string | undefined;
}

const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;

export const handOverOf = (facts: HandOverFacts) => {
  const tickets = facts.spec?.tickets ?? [];
  const named = (ticket: Ticket) => `ticket ${ticket.id} "${ticket.title}"`;
  const returned: HandOver = {
    revision: facts.spec?.revision ?? 0,
    tickets: tickets.length,
    criteria: Arr.reduce(tickets, 0, (sum, ticket) => sum + ticket.criteria.length),
    missing: [
      ...(facts.spec === null ? ["no spec yet"] : tickets.length === 0 ? ["no tickets"] : []),
      ...Arr.flatMap(tickets, (ticket) => {
        const domain = parseDomain(ticket.text);
        return [
          ...(ticket.criteria.length === 0 ? [`${named(ticket)} has no acceptance criteria`] : []),
          ...((ticket.repo ?? null) === null ? [`${named(ticket)} names no repository`] : []),
          ...(!domain.ok
            ? [
                `${named(ticket)} names an unrecognized domain "${domain.raw}" (expected one of ${Arr.join(WORK_DOMAINS, ", ")})`,
              ]
            : domain.domain === null
              ? [`${named(ticket)} names no domain`]
              : []),
        ];
      }),
      ...(facts.challenges === 0
        ? []
        : [`${counted(facts.challenges, "unanswered challenge")} on the Task`]),
      ...(facts.decisions === 0
        ? []
        : [`${counted(facts.decisions, "open decision")} on the Task`]),
    ],
    started: facts.started,
  };
  if (facts.workspace === undefined) {
    return returned;
  }
  const planned: HandOver = { ...returned, workspace: facts.workspace };
  return planned;
};

export const plansOf = (stateDir: string, task: string) => `${stateDir}/task-chats/${task}/plans`;

export const planDirOf = (stateDir: string, task: string, revision: number) =>
  `${plansOf(stateDir, task)}/${revision}`;

export const handOverLine = (task: string, revision: number) =>
  `hand ${task}'s spec revision ${revision} to Collie`;

// WARNING: a Task's own hand-over waiting for a yes is what readiness leads to, so it is not an open decision.
export const openDecisionsOn = (
  proposals: ReadonlyArray<ProposalLine>,
  task: string,
  runs: ReadonlyArray<Pick<RunFacts, "id" | "asking">>,
  now: number,
) => {
  const proposed = new Set([
    ...Arr.filterMap(escalationsFor(proposals, task, now), (line) =>
      line.actions.length > 0 && Arr.every(line.actions, (one) => one.kind === "task_start")
        ? Result.failVoid
        : Result.succeed(line.id),
    ),
    ...Arr.flatMap(runs, (run) => Arr.map(pendingFor(proposals, run.id, now), (line) => line.id)),
  ]);
  return Arr.reduce(runs, proposed.size, (sum, run) => sum + run.asking.length);
};

// WARNING: read only for a Task whose context mark moved, so a warm board asks no SQL.
export const readinessKeeper = () => {
  const kept = new Map<string, { readonly seq: number | string; readonly read: Readiness }>();
  return <E, R>(
    marks: ReadonlyArray<{ readonly task: string; readonly seq: number | string }>,
    readinessOf: (
      tasks: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, Readiness>, E, R>,
  ) =>
    Effect.gen(function* () {
      const stale = Arr.filter(marks, (mark) => kept.get(mark.task)?.seq !== mark.seq);
      if (stale.length > 0) {
        const read = yield* readinessOf(Arr.map(stale, (mark) => mark.task));
        for (const mark of stale) {
          kept.set(mark.task, {
            seq: mark.seq,
            read: read.get(mark.task) ?? { spec: null, challenges: 0 },
          });
        }
      }
      return (task: string) => kept.get(task)?.read;
    });
};

const slugOf = (title: string) =>
  pipe_(
    Str.toLowerCase(title),
    Str.replaceAll(/[^a-z0-9]+/g, "-"),
    Str.replaceAll(/^-+|-+$/g, ""),
    Str.slice(0, 60),
  ) || "ticket";

// WARNING: the form implement's ticket reader takes: one file per ticket, its number first.
export const planFiles = (text: string, tickets: ReadonlyArray<Ticket>) => {
  const returned: ReadonlyArray<readonly [string, string]> = [
    ["SPEC.md", text],
    ...Arr.map(tickets, (ticket) => {
      const number = pipe_(ticket.id, Str.padStart(2, "0"));
      return [
        `issues/${number}-${slugOf(ticket.title)}.md`,
        `# ${number}: ${ticket.title}\n\n${ticket.text}\n`,
      ] as const;
    }),
  ];
  return returned;
};

export interface PlanDirSyncResult {
  readonly updatedTickets: ReadonlyArray<string>;
  readonly skippedStartedTickets: ReadonlyArray<string>;
  readonly removedTickets: ReadonlyArray<string>;
}

const atomicWriteFile = Effect.fn("TaskHandOver.atomicWriteFile")(function* (
  targetPath: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  yield* fs.makeDirectory(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${yield* random.uuidV4()}`;
  yield* fs.writeFileString(tmp, content);
  yield* fs.rename(tmp, targetPath).pipe(Effect.tapError(() => fs.remove(tmp).pipe(Effect.ignore)));
});

// WARNING: mutates only unread upcoming ticket files in a Run's own plan dir; frozen Task revision folders and already-started tickets are never touched.
export const syncPlanDirTickets = Effect.fn("TaskHandOver.syncPlanDirTickets")(function* (
  planDir: string,
  spec: { readonly text: string; readonly tickets: ReadonlyArray<Ticket> },
  startedTickets: ReadonlySet<string>,
  seedFrom?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const issuesDir = path.join(planDir, "issues");
  const startedNums = new Set(Arr.map([...startedTickets], ticketNumber));
  const ownIssuesExists = yield* fs.exists(issuesDir).pipe(Effect.orElseSucceed(() => false));
  if (!ownIssuesExists && seedFrom !== undefined && seedFrom !== planDir) {
    const seedIssuesDir = path.join(seedFrom, "issues");
    const seededFiles = Arr.filter(
      yield* fs.readDirectory(seedIssuesDir).pipe(Effect.orElseSucceed(() => [])),
      (name) => Str.endsWith(".md")(name),
    );
    yield* fs.makeDirectory(issuesDir, { recursive: true });
    for (const name of seededFiles) {
      if (startedNums.has(ticketNumber(name))) {
        const content = yield* fs
          .readFileString(path.join(seedIssuesDir, name))
          .pipe(Effect.orElseSucceed(() => ""));
        yield* atomicWriteFile(path.join(issuesDir, name), content);
      }
    }
  }
  const existing = Arr.filter(
    yield* fs.readDirectory(issuesDir).pipe(Effect.orElseSucceed(() => [])),
    (name) => Str.endsWith(".md")(name),
  );
  const existingByNum = new Map<string, Array<string>>();
  for (const name of existing) {
    const num = ticketNumber(name);
    const list = existingByNum.get(num);
    if (list === undefined) {
      existingByNum.set(num, [name]);
    } else {
      list.push(name);
    }
  }

  yield* atomicWriteFile(path.join(planDir, "SPEC.md"), spec.text);

  const updatedTickets: Array<string> = [];
  const skippedStartedTickets: Array<string> = [];
  const removedTickets: Array<string> = [];
  const nextNums = new Set<string>();

  for (const [relPath, content] of planFiles(spec.text, spec.tickets)) {
    if (!Str.startsWith("issues/")(relPath)) {
      continue;
    }
    const fileName = Str.slice(7)(relPath);
    const num = ticketNumber(fileName);
    nextNums.add(num);
    if (startedNums.has(num)) {
      skippedStartedTickets.push(num);
      continue;
    }
    for (const prior of existingByNum.get(num) ?? []) {
      if (prior !== fileName) {
        yield* fs.remove(path.join(issuesDir, prior)).pipe(Effect.ignore);
      }
    }
    yield* atomicWriteFile(path.join(issuesDir, fileName), content);
    updatedTickets.push(fileName);
  }

  for (const name of existing) {
    const num = ticketNumber(name);
    if (!startedNums.has(num) && !nextNums.has(num)) {
      yield* fs.remove(path.join(issuesDir, name)).pipe(Effect.ignore);
      removedTickets.push(name);
    }
  }

  const returned: PlanDirSyncResult = {
    updatedTickets,
    skippedStartedTickets,
    removedTickets,
  };
  return returned;
});

type HandedRun = Pick<RunFacts, "id" | "asking" | "settled">;

// WARNING: given the build's own proposals, so the hand-over step reads no journal of its own.
export const withHandOvers = <
  V extends Pick<TaskView, "id" | "runs" | "queued" | "contextSeq">,
  E,
  R,
>(facts: {
  readonly stateDir: string;
  readonly views: ReadonlyArray<V>;
  readonly run: (id: string) => HandedRun | undefined;
  readonly proposals: ReadonlyArray<ProposalLine>;
  readonly now: number;
  readonly kept: ReturnType<typeof readinessKeeper>;
  readonly sourced?: (task: string) => number;
  readonly readinessOf: (
    tasks: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, Readiness>, E, R>;
}) =>
  Effect.gen(function* () {
    const fromSpec = (view: V) =>
      Arr.filterMap(view.runs, (id) => {
        const run = facts.run(id);
        const source = run === undefined ? undefined : workSourceOf(run.settled)?.value;
        return source !== undefined &&
          Str.startsWith(`${plansOf(facts.stateDir, view.id)}/`)(source)
          ? Result.succeed({ id, source })
          : Result.failVoid;
      });
    const handed = new Map(
      Arr.flatMap(facts.views, (view) => {
        const runs = view.queued === true ? [] : fromSpec(view);
        return view.queued === true || runs.length > 0 ? [[view.id, runs] as const] : [];
      }),
    );
    const readinessOf = yield* facts.kept(
      Arr.filterMap(facts.views, (view) =>
        handed.has(view.id)
          ? Result.succeed({
              task: view.id,
              seq: `${view.contextSeq ?? 0}:${facts.sourced?.(view.id) ?? 0}`,
            })
          : Result.failVoid,
      ),
      facts.readinessOf,
    );
    return Arr.map(facts.views, (view) => {
      const runs = handed.get(view.id);
      const kept = readinessOf(view.id);
      const unchanged: V & { readonly handOver?: HandOver } = view;
      if (runs === undefined || kept === undefined) {
        return unchanged;
      }
      const plan =
        kept.spec === null ? null : planDirOf(facts.stateDir, view.id, kept.spec.revision);
      const started = Arr.findFirst(runs, (one) => one.source === plan);
      const handOver = handOverOf({
        spec: kept.spec,
        challenges: kept.challenges,
        decisions: openDecisionsOn(
          facts.proposals,
          view.id,
          Arr.filterMap(view.runs, (id) => Result.fromNullishOr(facts.run(id), () => undefined)),
          facts.now,
        ),
        started: Option.isSome(started) ? started.value.id : null,
        workspace: kept.workspace,
      });
      const returned: V & { readonly handOver?: HandOver } = { ...view, handOver };
      return returned;
    });
  });
