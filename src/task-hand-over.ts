import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { Effect, Option, Result } from "effect";
import type { HandOver, TaskView } from "./board-model";
import { unanswered } from "./proposals";
import type { ProposalLine } from "./proposals";
import type { RunFacts } from "./runs";
import type { Readiness } from "./task-context";
import { workSourceOf } from "./strategies";
import { parseDomain } from "./plan";
import { WORK_DOMAINS } from "./settings";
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

const indexedOpen = new WeakMap<
  ReadonlyArray<ProposalLine>,
  {
    readonly now: number;
    readonly byTask: ReadonlyMap<string, ReadonlyArray<string>>;
    readonly byRun: ReadonlyMap<string, ReadonlyArray<string>>;
  }
>();

const openIndexOf = (proposals: ReadonlyArray<ProposalLine>, now: number) => {
  const kept = indexedOpen.get(proposals);
  if (kept?.now === now) {
    return kept;
  }
  const byTask = new Map<string, Array<string>>();
  const byRun = new Map<string, Array<string>>();
  for (const line of unanswered(proposals, now)) {
    if (line.escalation !== undefined) {
      const task = line.escalation.task;
      if (
        task === undefined ||
        (line.actions.length > 0 && Arr.every(line.actions, (one) => one.kind === "task_start"))
      ) {
        continue;
      }
      const list = byTask.get(task);
      if (list === undefined) {
        byTask.set(task, [line.id]);
      } else {
        list.push(line.id);
      }
    } else {
      for (const target of line.targets) {
        const list = byRun.get(target.run);
        if (list === undefined) {
          byRun.set(target.run, [line.id]);
        } else {
          list.push(line.id);
        }
      }
    }
  }
  const built = { now, byTask, byRun };
  indexedOpen.set(proposals, built);
  return built;
};

// WARNING: a Task's own hand-over waiting for a yes is what readiness leads to, so it is not an open decision.
export const openDecisionsOn = (
  proposals: ReadonlyArray<ProposalLine>,
  task: string,
  runs: ReadonlyArray<Pick<RunFacts, "id" | "asking">>,
  now: number,
) => {
  const { byTask, byRun } = openIndexOf(proposals, now);
  const taskIds = byTask.get(task);
  if (runs.length === 0) {
    return taskIds === undefined ? 0 : new Set(taskIds).size;
  }
  const proposed = new Set<string>(taskIds);
  let asking = 0;
  for (const run of runs) {
    asking += run.asking.length;
    const runIds = byRun.get(run.id);
    if (runIds !== undefined) {
      for (const id of runIds) {
        proposed.add(id);
      }
    }
  }
  return proposed.size + asking;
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
