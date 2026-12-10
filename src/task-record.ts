// WARNING: a Task's record is read from its own revisions and posts, never from a Run's files.
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Cause, Effect, Exit } from "effect";
import type { Schema } from "effect";
import type { Artefact } from "./artefact-model";
import { newestFirst } from "./runs";
import type { RunFacts } from "./runs";
import { compareSpecs, doneIn, objectiveIn } from "./task-spec";
import type { SpecTicket } from "./task-spec";
import { activityOf, contextOf } from "./task-context";
import type { TaskPost, TaskSpec } from "./task-context";
import { Tasks, decodeTaskOption, readTask } from "./task";
import { LinearIndex } from "./linear-index";
import type {
  FinishedTasksRead,
  PostView,
  SpecView,
  TaskContextRead,
  TaskRunsRead,
} from "./task-context-model";

const view = (spec: TaskSpec) => {
  const returned: Schema.Schema.Type<typeof SpecView> = {
    revision: spec.revision,
    at: spec.at,
    actor: spec.actor,
    rationale: spec.rationale,
    objective: objectiveIn(spec.text),
    done: doneIn(spec.text),
    text: spec.text,
    tickets: Arr.map(spec.tickets, (ticket: SpecTicket) => ({
      id: ticket.id,
      title: ticket.title,
      blockedBy: ticket.blockedBy,
      criteria: ticket.criteria,
      afterMerge: ticket.afterMerge,
    })),
    source:
      spec.source === null
        ? null
        : {
            kind: spec.source.kind,
            run: spec.source.run,
            machine: spec.source.machine,
            plan: spec.source.plan,
            planDigest: spec.source.planDigest,
          },
  };
  return returned;
};

const postView = (post: TaskPost) => {
  const returned: Schema.Schema.Type<typeof PostView> = {
    seq: post.seq,
    id: post.id,
    kind: post.kind,
    at: post.at,
    actor: { by: post.actor.by, kind: post.actor.kind },
    text: post.text,
    about: post.about,
    source:
      post.source === null
        ? null
        : {
            kind: post.source.kind,
            run: post.source.run ?? null,
            agent: post.source.agent ?? null,
            revision: post.source.revision ?? null,
          },
  };
  return returned;
};

export const readTaskContext = Effect.fn("TaskContext.read")(function* (input: {
  readonly task: string;
  readonly revision?: number | undefined;
  readonly before?: number | undefined;
  readonly limit?: number | undefined;
  readonly compare?: { readonly from: number; readonly to: number } | undefined;
}) {
  const task = yield* readTask(input.task).pipe(Effect.orElseSucceed(() => null));
  if (task === null) {
    return null;
  }
  const context = yield* contextOf(input.task);
  const activity = yield* activityOf(input.task, {
    limit: input.limit ?? 50,
    before: input.before,
  });
  const named =
    input.revision === undefined ? context.current : (context.at(input.revision) ?? null);
  const from = input.compare === undefined ? null : (context.at(input.compare.from) ?? null);
  const to = input.compare === undefined ? null : (context.at(input.compare.to) ?? null);
  const compared = from === null || to === null ? null : compareSpecs(from, to);
  const linked = task.linear;
  const journal =
    linked === undefined
      ? null
      : yield* LinearIndex.use((index) => index.journal(linked.issue, task.id));
  const read: TaskContextRead = {
    task: task.id,
    label: task.label,
    instruction: task.instruction ?? null,
    current: context.current === null ? null : view(context.current),
    spec: named === null ? null : view(named),
    revisions: Arr.map(context.revisions, view),
    comparison:
      compared === null
        ? null
        : {
            from: compared.from,
            to: compared.to,
            rationale: compared.rationale,
            sections: compared.sections,
            addedTickets: Arr.map(compared.addedTickets, (ticket) => ({
              id: ticket.id,
              title: ticket.title,
              blockedBy: ticket.blockedBy,
              criteria: ticket.criteria,
              afterMerge: ticket.afterMerge,
            })),
            removedTickets: Arr.map(compared.removedTickets, (ticket) => ({
              id: ticket.id,
              title: ticket.title,
              blockedBy: ticket.blockedBy,
              criteria: ticket.criteria,
              afterMerge: ticket.afterMerge,
            })),
            changedTickets: compared.changedTickets,
          },
    activity: { posts: Arr.map(activity.posts, postView), older: activity.older },
    decisions: activity.decisions,
    unresolved: activity.unresolved,
  };
  return linked === undefined || journal === null
    ? read
    : {
        ...read,
        linear: {
          identifier: linked.identifier,
          url: linked.url,
          progress: Arr.map(journal.progress, (one) => ({
            event: one.event,
            kind: one.kind,
            state: one.state,
            text: one.text,
            at: one.at,
            url: one.linked?.url ?? null,
            fix: one.state === "linked" ? null : (one.failure?.fix ?? null),
          })),
          unreadable: journal.unreadable,
        },
      };
});

const NOT_EVIDENCE = new Set(["input", "handoff"]);
export const taskEvidence = (items: ReadonlyArray<Artefact>) =>
  Arr.filter(items, (item) => !NOT_EVIDENCE.has(item.role));

export const readTaskRuns = Effect.fn("TaskRuns.read")(function* <E, R>(input: {
  readonly installation: string;
  readonly runs: Effect.Effect<ReadonlyArray<RunFacts>>;
  readonly evidence: (run: RunFacts) => Effect.Effect<ReadonlyArray<Artefact>, E, R>;
  readonly task: string;
  readonly before?: string | undefined;
  readonly limit?: number | undefined;
}) {
  const task = yield* readTask(input.task).pipe(Effect.orElseSucceed(() => null));
  if (task === null) {
    return null;
  }
  const runs = newestFirst(yield* input.runs);
  const from =
    input.before === undefined
      ? 0
      : Option.getOrElse(
          Arr.findFirstIndex(runs, (run) => run.id === input.before),
          () => runs.length - 1,
        ) + 1;
  const page = Arr.take(Arr.drop(runs, from), Math.min(Math.max(input.limit ?? 20, 1), 100));
  const read = yield* Effect.forEach(
    page,
    (run) =>
      Effect.exit(input.evidence(run)).pipe(
        Effect.map((evidence) => ({
          installation: input.installation,
          run: run.id,
          workflow: run.workflow,
          state: run.state,
          created: run.created,
          finished: run.finished,
          evidence: Exit.isSuccess(evidence) ? taskEvidence(evidence.value) : [],
          unavailable: Exit.isSuccess(evidence)
            ? null
            : Str.split(Str.trim(Cause.pretty(evidence.cause)), "\n")[0],
          ...(run.worktree !== null && { checkout: run.worktree.path }),
        })),
      ),
    { concurrency: 4 },
  );
  const record: TaskRunsRead = {
    task: task.id,
    runs: read,
    older: runs.length - from - page.length,
    unreadable: null,
  };
  return { record, page };
});

const cursorOf = (before: string | undefined) =>
  Option.flatMap(Option.fromUndefinedOr(before), (written) =>
    Option.map(
      Option.filter(Str.indexOf(":")(written), (at) => at > 0),
      (at) => ({ at: Number(Str.slice(0, at)(written)), task: Str.slice(at + 1)(written) }),
    ),
  );

type FinishedTask = FinishedTasksRead["tasks"][number];

export const readFinishedTasks = Effect.fn("FinishedTasks.read")(function* (input: {
  readonly installation: string;
  readonly project?: { readonly installation: string; readonly id: string } | undefined;
  readonly q?: string | undefined;
  readonly before?: string | undefined;
  readonly limit?: number | undefined;
}) {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  const rows = yield* Tasks.use((tasks) =>
    tasks.archived({
      project: input.project,
      q: input.q === undefined || Str.trim(input.q) === "" ? undefined : Str.trim(input.q),
      after: Option.getOrUndefined(cursorOf(input.before)),
      limit: limit + 1,
    }),
  );
  const page = Arr.take(rows, limit);
  const last = page.at(-1);
  return {
    tasks: Arr.flatMap(page, (row) =>
      Option.toArray(
        Option.map(decodeTaskOption(row.record), (task) => {
          const listed: FinishedTask = {
            installation: input.installation,
            task: row.task,
            label: task.label,
            projectId: task.project ?? null,
            archivedAt: row.archived_at,
            run: row.run,
            runs: row.runs,
            workflow: row.workflow,
          };
          const ended: FinishedTask =
            row.ending === null ? listed : { ...listed, ending: row.ending };
          const merged: FinishedTask = row.mr === null ? ended : { ...ended, mr: row.mr };
          return row.archived_by === "age" || row.archived_by === "hand"
            ? { ...merged, archivedBy: row.archived_by }
            : merged;
        }),
      ),
    ),
    next: rows.length > limit && last !== undefined ? `${last.archived_at}:${last.task}` : null,
  } satisfies FinishedTasksRead;
});
