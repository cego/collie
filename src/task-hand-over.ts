import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import type { HandOver, TaskView } from "./board-model";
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
export const openDecisions = (view: Pick<TaskView, "id" | "decision" | "questions">) => {
  const questions =
    view.questions?.length ?? (view.decision === null || view.decision.kind !== "question" ? 0 : 1);
  const proposed =
    view.decision?.kind === "proposal" &&
    !Arr.every(view.decision.actions, (action) =>
      pipe_(action.text, Str.startsWith(`hand ${view.id}'s spec`)),
    );
  return questions + (proposed ? 1 : 0);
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
