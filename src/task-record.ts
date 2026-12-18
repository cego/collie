import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Cause, Effect, Exit, FileSystem, Path } from "effect";
import type { Schema } from "effect";
import type { Mutable } from "effect/Types";
import type { Artefact } from "./artefact-model";
import type { Disposition } from "./board-model";
import { latestDispositions, refRuns } from "./disposition";
import { MAX_LIMIT } from "./run-list";
import { runOfDir } from "./run-records";
import { factsOfView, newestFirst } from "./runs";
import type { RunFacts } from "./runs";
import { Registry } from "./engine";
import type { RunView } from "./engine";
import { HostRefused } from "./board-model";
import { compareSpecs, doneIn, objectiveIn } from "./task-spec";
import type { SpecTicket } from "./task-spec";
import { activityOf, contextOf, TaskContext } from "./task-context";
import type { TaskPost, TaskSpec } from "./task-context";
import { criterionKey } from "./output";
import { orderedTicketsOf } from "./plan";
import { changeDisplayName, changeKey, planReposOf } from "./plan";
import { planDirOf } from "./run-detail";
import { stringifyJson } from "./json";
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
      repo: ticket.repo ?? null,
      criteria: ticket.criteria,
      afterMerge: ticket.afterMerge,
      text: ticket.text,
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

export const checklistTickets = Effect.fn("TaskContext.checklistTickets")(function* (
  stateDir: string,
  task: string,
  spec: TaskSpec | null,
) {
  if (spec !== null) {
    return spec.tickets;
  }
  const registry = yield* Effect.serviceOption(Registry);
  if (Option.isNone(registry)) {
    return yield* new HostRefused({ reason: "reading the Task's plan requires its host" });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let after: { readonly admitted: string; readonly run: string } | null = null;
  for (;;) {
    const [run]: ReadonlyArray<RunView> = yield* registry.value.history(after, 1, { task });
    if (run === undefined) {
      return null;
    }
    const plan = yield* planDirOf(factsOfView(stateDir, run)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (
      plan !== null &&
      (yield* fs.exists(path.join(plan, "SPEC.md")).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return Arr.map(yield* orderedTicketsOf(plan), ({ number, criteria }) => ({
        id: number,
        criteria,
      }));
    }
    after = { admitted: run.created, run: run.runId };
  }
});

const criterionRef = (ticket: string, key: string) => stringifyJson([ticket, key]);

export const readTaskContext = Effect.fn("TaskContext.read")(function* (input: {
  readonly task: string;
  readonly stateDir: string;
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
  const tickets = yield* checklistTickets(input.stateDir, input.task, context.current);
  const ticks = tickets === null ? [] : yield* TaskContext.use((data) => data.ticks(input.task));
  const byCriterion = new Map(
    Arr.map(ticks, (tick) => [criterionRef(tick.ticket, tick.key), tick] as const),
  );
  const criteria =
    tickets === null
      ? null
      : Arr.flatMap(tickets, ({ id: ticket, criteria }) =>
          Arr.map(criteria, (criterion) => {
            const tick = byCriterion.get(criterionRef(ticket, criterionKey(criterion)));
            return tick === undefined
              ? { ticket, criterion }
              : {
                  ticket,
                  criterion,
                  tick: {
                    ticked: tick.ticked === 1,
                    by: { name: tick.name, origin: tick.origin },
                    at: tick.at,
                  },
                };
          }),
        );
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
  const read: Mutable<TaskContextRead> = {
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
  if (criteria !== null) {
    read.criteria = criteria;
  }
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

const successorOf = (line: Disposition, machine: string, known: ReadonlySet<string>) => {
  if (line.successor !== undefined) {
    return { run: line.successor.run, machine: line.successor.machine.name };
  }
  const run = Arr.findFirst(refRuns(line.ref, machine), (word) => known.has(word));
  return Option.isSome(run) ? { run: run.value } : undefined;
};

const dispositionView = (line: Disposition, machine: string, known: ReadonlySet<string>) => {
  const successor = line.kind === "superseded" ? successorOf(line, machine, known) : undefined;
  const { kind, ref, at, by, note } = line;
  return successor === undefined
    ? { kind, ref, at, by, note }
    : { kind, ref, at, by, note, successor };
};

export const readTaskRuns = Effect.fn("TaskRuns.read")(function* <E, R>(input: {
  readonly installation: string;
  readonly machine: string;
  readonly runs: Effect.Effect<ReadonlyArray<RunFacts>>;
  readonly known: (runs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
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
  // WARNING: read for every Run of the Task, so a Run on another page still names its successor.
  const dispositions = latestDispositions(Arr.map(runs, (run) => runOfDir(run.dir))).pipe(
    Effect.map((read) =>
      Arr.map(runs, (run) => [run.id, read.get(runOfDir(run.dir)) ?? null] as const),
    ),
    Effect.flatMap((latests) => {
      const ours = new Set(Arr.map(runs, (run) => run.id));
      const named = new Set(
        Arr.flatMap(latests, ([, line]) =>
          line?.kind === "superseded" && line.successor === undefined
            ? Arr.filter(refRuns(line.ref, input.machine), (word) => !ours.has(word))
            : [],
        ),
      );
      return Effect.map(
        Effect.map(
          Effect.forEach(Arr.chunksOf([...named], MAX_LIMIT), input.known, { concurrency: 1 }),
          Arr.flatten,
        ),
        (found) => {
          const known = new Set([...ours, ...found]);
          return Arr.map(
            latests,
            ([run, line]) =>
              [
                run,
                line === null ? undefined : dispositionView(line, input.machine, known),
              ] as const,
          );
        },
      );
    }),
  );
  const [evidenced, lines] = yield* Effect.all(
    [
      Effect.forEach(page, (run) => Effect.exit(input.evidence(run)), { concurrency: 4 }),
      dispositions,
    ],
    { concurrency: 2 },
  );
  const disposed = new Map(lines);
  const takesOverFrom = new Map<string, Array<string>>();
  for (const run of runs) {
    const successor = disposed.get(run.id)?.successor;
    if (successor !== undefined && successor.machine === undefined) {
      takesOverFrom.set(successor.run, [...(takesOverFrom.get(successor.run) ?? []), run.id]);
    }
  }
  const byId = new Map(Arr.map(runs, (run) => [run.id, run]));
  const parentIds = [
    ...new Set(
      Arr.flatMap(page, (run) =>
        run.parent !== null && run.repo !== null && byId.has(run.parent) ? [run.parent] : [],
      ),
    ),
  ];
  const wavesByParent = new Map<string, ReadonlyMap<string, number>>();
  for (const parentId of parentIds) {
    const parent = byId.get(parentId)!;
    const planDir = yield* planDirOf(parent).pipe(Effect.orElseSucceed(() => null));
    const plan =
      planDir === null
        ? null
        : yield* planReposOf(planDir, parent.cwd).pipe(Effect.orElseSucceed(() => null));
    if (plan !== null && plan.refusal === null) {
      wavesByParent.set(
        parentId,
        new Map(
          Arr.flatMap(plan.waves, (wave, at) => Arr.map(wave, (key) => [key, at + 1] as const)),
        ),
      );
    }
  }
  const read = Arr.map(page, (run, at) => {
    const evidence = evidenced[at]!;
    const change =
      run.repo !== null
        ? changeDisplayName({ path: run.repo, change: run.change })
        : run.change != null && run.change !== ""
          ? run.change
          : undefined;
    const wave =
      run.parent !== null && run.repo !== null
        ? (wavesByParent
            .get(run.parent)
            ?.get(changeKey({ path: run.repo, change: run.change ?? undefined })) ?? 1)
        : undefined;
    return {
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
      ...(disposed.get(run.id) !== undefined && { disposition: disposed.get(run.id)! }),
      ...(takesOverFrom.has(run.id) && { takesOverFrom: takesOverFrom.get(run.id)! }),
      ...(run.parent !== null && { parent: run.parent }),
      ...(wave !== undefined && { wave }),
      ...(change !== undefined && { change }),
    };
  });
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
          const withMr: FinishedTask = row.mr === null ? ended : { ...ended, mr: row.mr };
          const merged: FinishedTask =
            row.merged_into === null
              ? withMr
              : {
                  ...withMr,
                  mergedInto:
                    row.merged_into_shared === null
                      ? { branch: row.merged_into }
                      : { branch: row.merged_into, shared: row.merged_into_shared },
                };
          return row.archived_by === "age" || row.archived_by === "hand"
            ? { ...merged, archivedBy: row.archived_by }
            : merged;
        }),
      ),
    ),
    next: rows.length > limit && last !== undefined ? `${last.archived_at}:${last.task}` : null,
  } satisfies FinishedTasksRead;
});
