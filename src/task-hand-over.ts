import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { Effect, Result } from "effect";
import type { HandOver } from "./board-model";
import { escalationsFor, pendingFor } from "./proposals";
import type { ProposalLine } from "./proposals";
import type { RunFacts } from "./runs";
import type { Readiness } from "./task-context";
import type { SpecTicket } from "./task-spec";

export const HAND_OVER_WORKFLOW = "implement";

type Ticket = Pick<SpecTicket, "id" | "title" | "repo" | "criteria" | "text">;

export interface HandOverFacts {
  readonly spec: { readonly revision: number; readonly tickets: ReadonlyArray<Ticket> } | null;
  readonly challenges: number;
  readonly decisions: number;
  readonly started: string | null;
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
      ...Arr.flatMap(tickets, (ticket) => [
        ...(ticket.criteria.length === 0 ? [`${named(ticket)} has no acceptance criteria`] : []),
        ...((ticket.repo ?? null) === null ? [`${named(ticket)} names no repository`] : []),
      ]),
      ...(facts.challenges === 0
        ? []
        : [`${counted(facts.challenges, "unanswered challenge")} on the Task`]),
      ...(facts.decisions === 0
        ? []
        : [`${counted(facts.decisions, "open decision")} on the Task`]),
    ],
    started: facts.started,
  };
  return returned;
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
      Arr.every(line.actions, (one) => one.kind === "task_start")
        ? Result.failVoid
        : Result.succeed(line.id),
    ),
    ...Arr.flatMap(runs, (run) => Arr.map(pendingFor(proposals, run.id, now), (line) => line.id)),
  ]);
  return Arr.reduce(runs, proposed.size, (sum, run) => sum + run.asking.length);
};

// WARNING: read only for a Task whose context mark moved, so a warm board asks no SQL.
export const readinessKeeper = () => {
  const kept = new Map<string, { readonly seq: number; readonly read: Readiness }>();
  return <E, R>(
    marks: ReadonlyArray<{ readonly task: string; readonly seq: number }>,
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
