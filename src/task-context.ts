// WARNING: append-only: a revision, a pin or a post is never rewritten, so an older link keeps opening what it recorded.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Context, Effect, Layer, Option, Result, Schema, Semaphore, flow } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { sha256Hex } from "./attachments";
import { criteriaEvidence, passingAt } from "./hand-over";
import type { Criterion } from "./output";
import type { Verification } from "./verify";
import { orderedTickets } from "./plan";
import { WORK_DOMAINS } from "./settings";
import type { SpecTicket } from "./task-spec";
import { objectiveIn, doneIn, repoIn, requirementsIn, ticketsInSpec } from "./task-spec";
import { afterMergeIn } from "./plan";
import { readTask } from "./task";
import { readProject } from "./project";
import { writtenBy } from "./project-model";
import type { ProjectDescription } from "./project-model";
import { Artefacts, blob, projectOwner } from "./artefacts";
import type { Owner } from "./artefacts";
import type { Artefact } from "./artefact-model";
import { TASKS } from "./task";
import { nowIso } from "./time";
import { TaskWrites } from "./store-writes";
import { FileSystem, Path } from "effect";

const Actor = Schema.Struct({
  by: Schema.String,
  kind: Schema.Literals(["human", "agent", "host"]),
});
export type Actor = typeof Actor.Type;

const SpecSource = Schema.Struct({
  // WARNING: adopted is a Run's plan as it stood; edit is the revision its editor saw.
  kind: Schema.Literals(["run", "edit"]),
  run: Schema.NullOr(Schema.String),
  machine: Schema.NullOr(Schema.String),
  plan: Schema.NullOr(Schema.String),
  planDigest: Schema.NullOr(Schema.String),
  from: Schema.NullOr(Schema.Finite),
});

const TicketSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  blockedBy: Schema.Array(Schema.String),
  criteria: Schema.Array(Schema.String),
  afterMerge: Schema.Array(Schema.String),
  checks: Schema.Array(Schema.String),
  text: Schema.String,
  repo: Schema.optionalKey(Schema.NullOr(Schema.String)),
  domain: Schema.optionalKey(Schema.NullOr(Schema.Literals(WORK_DOMAINS))),
});

export const TaskSpecSchema = Schema.Struct({
  task: Schema.String,
  revision: Schema.Finite,
  at: Schema.String,
  actor: Schema.String,
  rationale: Schema.NullOr(Schema.String),
  text: Schema.String,
  tickets: Schema.Array(TicketSchema),
  source: Schema.NullOr(SpecSource),
  digest: Schema.String,
});

export const TaskPinSchema = Schema.Struct({
  run: Schema.String,
  task: Schema.String,
  revision: Schema.Finite,
  at: Schema.String,
  digest: Schema.String,
  // WARNING: the words the agent was admitted with, kept here so an amendment cannot rewrite them.
  briefing: Schema.String,
});

const PostSource = Schema.Struct({
  kind: Schema.Literals(["run", "agent", "review", "answer", "spec", "plan", "decision"]),
  run: Schema.optionalKey(Schema.NullOr(Schema.String)),
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  machine: Schema.optionalKey(Schema.NullOr(Schema.String)),
  revision: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  decision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  report: Schema.optionalKey(Schema.NullOr(Schema.String)),
  ref: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export const TaskPostSchema = Schema.Struct({
  task: Schema.String,
  seq: Schema.Finite,
  id: Schema.String,
  kind: Schema.Literals([
    "comment",
    "decision",
    "challenge",
    "resolution",
    "run_started",
    "run_ended",
    "review",
    "answer",
    "adopted",
    "amended",
    "commitment",
  ]),
  at: Schema.String,
  actor: Actor,
  text: Schema.String,
  source: Schema.NullOr(PostSource),
  about: Schema.Array(Schema.String),
  // WARNING: a post that asks something is only closed by a resolution naming it.
  question: Schema.Boolean,
});

export type TaskSpec = Schema.Schema.Type<typeof TaskSpecSchema>;
export type TaskPin = Schema.Schema.Type<typeof TaskPinSchema>;
export type TaskPost = Schema.Schema.Type<typeof TaskPostSchema>;

const SpecJson = Schema.fromJsonString(TaskSpecSchema);
const PinJson = Schema.fromJsonString(TaskPinSchema);
const PostJson = Schema.fromJsonString(TaskPostSchema);
const encodeSpec = flow(Schema.encodeResult(SpecJson), Result.getOrThrow);
const encodePin = flow(Schema.encodeResult(PinJson), Result.getOrThrow);
const encodePost = flow(Schema.encodeResult(PostJson), Result.getOrThrow);
const decodeSpec = Schema.decodeOption(SpecJson);
const decodePin = Schema.decodeOption(PinJson);
const decodePost = Schema.decodeOption(PostJson);

export const TASK_CONTEXT = "collie/task-context";

interface CriterionTickRow {
  readonly ticket: string;
  readonly key: string;
  readonly ticked: 0 | 1;
  readonly name: string;
  readonly origin: string;
  readonly at: string;
}

export interface ContextApi {
  readonly revisions: (task: string) => Effect.Effect<ReadonlyArray<TaskSpec>>;
  readonly revision: (task: string, revision: number) => Effect.Effect<TaskSpec | null>;
  readonly append: (spec: TaskSpec) => Effect.Effect<TaskSpec | null>;
  readonly pin: (pin: TaskPin) => Effect.Effect<TaskPin>;
  readonly pinned: (run: string) => Effect.Effect<TaskPin | null>;
  readonly posts: (
    task: string,
    limit: number,
    before: number | null,
  ) => Effect.Effect<ReadonlyArray<TaskPost>>;
  readonly add: (
    post: Omit<TaskPost, "seq"> & { readonly seq?: number | undefined },
  ) => Effect.Effect<TaskPost | null>;
  readonly ticks: (task: string) => Effect.Effect<ReadonlyArray<CriterionTickRow>>;
  readonly tick: (
    row: CriterionTickRow & {
      readonly task: string;
      readonly request: string;
      readonly criterion: string;
    },
  ) => Effect.Effect<void>;
  readonly locked: <A, E, R>(
    task: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly mark: (task: string) => Effect.Effect<number>;
  readonly marksOf?: (tasks: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, number>>;
  readonly readinessOf: (
    tasks: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, Readiness>>;
}

export interface Readiness {
  readonly spec: TaskSpec | null;
  readonly challenges: number;
  readonly workspace?: string;
}

export class TaskContext extends Context.Service<TaskContext, ContextApi>()("collie/TaskContext") {}

const specsOf = (rows: ReadonlyArray<{ readonly record: string }>) =>
  Arr.flatMap(rows, (row) => Option.toArray(decodeSpec(row.record)));

export const taskContextLayer = Layer.effect(TaskContext)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    const told = Option.getOrUndefined(yield* Effect.serviceOption(TaskWrites));
    const locks = new Map<string, Semaphore.Semaphore>();
    const lockOf = (task: string) => {
      const lock = locks.get(task) ?? Semaphore.makeUnsafe(1);
      locks.set(task, lock);
      return lock;
    };
    // WARNING: told by Task, or the board keeps the card whose context mark moved.
    const changed = (task: string) =>
      Effect.andThen(
        Effect.sync(() => told?.([task])),
        reactivity.invalidate([TASK_CONTEXT, TASKS]),
      );
    return {
      revisions: (task) =>
        sql<{ readonly record: string }>`
          SELECT record FROM collie_task_specs WHERE task = ${task} ORDER BY revision
        `.pipe(Effect.map(specsOf), Effect.orDie),
      revision: (task, revision) =>
        sql<{ readonly record: string }>`
          SELECT record FROM collie_task_specs WHERE task = ${task} AND revision = ${revision}
        `.pipe(
          Effect.map((rows) => specsOf(rows)[0] ?? null),
          Effect.orDie,
        ),
      append: (spec) =>
        sql
          .withTransaction(
            sql<{ readonly revision: number }>`
              INSERT INTO collie_task_specs (task, revision, record, at)
              VALUES (${spec.task}, ${spec.revision}, ${encodeSpec(spec)}, ${spec.at})
              ON CONFLICT (task, revision) DO NOTHING
              RETURNING revision
            `,
          )
          .pipe(
            Effect.flatMap((written) =>
              written.length > 0 ? Effect.as(changed(spec.task), spec) : Effect.succeed(null),
            ),
            Effect.orDie,
          ),
      pin: (pin) =>
        lockOf(pin.task).withPermits(1)(
          sql
            .withTransaction(
              sql`
                INSERT INTO collie_task_pins (run, task, revision, record)
                VALUES (${pin.run}, ${pin.task}, ${pin.revision}, ${encodePin(pin)})
                ON CONFLICT (run) DO NOTHING
              `,
            )
            .pipe(Effect.andThen(changed(pin.task)), Effect.as(pin), Effect.orDie),
        ),
      pinned: (run) =>
        sql<{ readonly record: string }>`
          SELECT record FROM collie_task_pins WHERE run = ${run}
        `.pipe(
          Effect.map((rows) => Option.getOrNull(decodePin(rows[0]?.record ?? ""))),
          Effect.orDie,
        ),
      posts: (task, limit, before) =>
        sql<{ readonly record: string }>`
          SELECT record FROM collie_task_posts
          WHERE task = ${task} AND (${before} IS NULL OR seq < ${before})
          ORDER BY seq DESC LIMIT ${limit}
        `.pipe(
          Effect.map((rows) =>
            Arr.reverse(Arr.flatMap(rows, (row) => Option.toArray(decodePost(row.record)))),
          ),
          Effect.orDie,
        ),
      add: (post) =>
        lockOf(post.task).withPermits(1)(
          sql
            .withTransaction(
              Effect.gen(function* () {
                const rows = yield* sql<{ readonly seq: number }>`
                  SELECT COALESCE(MAX(seq), 0) + 1 AS seq
                  FROM collie_task_posts
                  WHERE task = ${post.task}
                `;
                const next: TaskPost = { ...post, seq: rows[0]?.seq ?? 1 };
                const written = yield* sql<{ readonly id: string }>`
                  INSERT INTO collie_task_posts (task, seq, id, at, record)
                  VALUES (${next.task}, ${next.seq}, ${next.id}, ${next.at}, ${encodePost(next)})
                  ON CONFLICT (task, id) DO NOTHING
                  RETURNING id
                `;
                return written.length > 0 ? next : null;
              }),
            )
            .pipe(
              Effect.tap((written) => (written === null ? Effect.void : changed(post.task))),
              Effect.orDie,
            ),
        ),
      ticks: (task) =>
        sql<CriterionTickRow>`
          SELECT ticket, key, ticked, name, origin, at FROM collie_criterion_ticks
          WHERE seq IN (
            SELECT MAX(seq) FROM collie_criterion_ticks WHERE task = ${task} GROUP BY ticket, key
          )
        `.pipe(Effect.orDie),
      tick: (row) =>
        lockOf(row.task).withPermits(1)(
          sql
            .withTransaction(
              sql`
                INSERT INTO collie_criterion_ticks (task, request, ticket, criterion, key, ticked, name, origin, at)
                VALUES (${row.task}, ${row.request}, ${row.ticket}, ${row.criterion}, ${row.key},
                        ${row.ticked}, ${row.name}, ${row.origin}, ${row.at})
                ON CONFLICT (task, request) DO NOTHING
              `,
            )
            .pipe(Effect.andThen(changed(row.task)), Effect.orDie),
        ),
      locked: (task, effect) => Effect.suspend(() => lockOf(task).withPermits(1)(effect)),
      mark: (task) =>
        sql<{ readonly mark: number }>`
          SELECT (SELECT COALESCE(MAX(seq), 0) FROM collie_task_posts WHERE task = ${task})
            + (SELECT COALESCE(MAX(revision), 0) FROM collie_task_specs WHERE task = ${task})
            + (SELECT COALESCE(MAX(seq), 0) FROM collie_criterion_ticks WHERE task = ${task}) AS mark
        `.pipe(
          Effect.map((rows) => rows[0]?.mark ?? 0),
          Effect.orDie,
        ),
      marksOf: (tasks) =>
        tasks.length === 0
          ? Effect.succeed(new Map<string, number>())
          : Effect.gen(function* () {
              const posts = yield* sql<{ readonly task: string; readonly m: number }>`
                SELECT task, COALESCE(MAX(seq), 0) AS m FROM collie_task_posts
                WHERE task IN ${sql.in(tasks)} GROUP BY task
              `;
              const specs = yield* sql<{ readonly task: string; readonly m: number }>`
                SELECT task, COALESCE(MAX(revision), 0) AS m FROM collie_task_specs
                WHERE task IN ${sql.in(tasks)} GROUP BY task
              `;
              const ticks = yield* sql<{ readonly task: string; readonly m: number }>`
                SELECT task, COALESCE(MAX(seq), 0) AS m FROM collie_criterion_ticks
                WHERE task IN ${sql.in(tasks)} GROUP BY task
              `;
              const marks = new Map<string, number>();
              for (const row of [...posts, ...specs, ...ticks]) {
                marks.set(row.task, (marks.get(row.task) ?? 0) + row.m);
              }
              return marks;
            }).pipe(Effect.orDie),
      readinessOf: (tasks) =>
        tasks.length === 0
          ? Effect.succeed(new Map<string, Readiness>())
          : Effect.gen(function* () {
              const specs = yield* sql<{ readonly task: string; readonly record: string }>`
                SELECT task, record FROM collie_task_specs
                WHERE task IN ${sql.in(tasks)}
                  AND revision = (SELECT MAX(revision) FROM collie_task_specs AS later WHERE later.task = collie_task_specs.task)
              `;
              const posts = yield* sql<{ readonly task: string; readonly record: string }>`
                SELECT task, record FROM collie_task_posts WHERE task IN ${sql.in(tasks)}
              `;
              const latest = new Map(
                Arr.flatMap(specs, (row) =>
                  Option.toArray(
                    Option.map(decodeSpec(row.record), (spec) => [row.task, spec] as const),
                  ),
                ),
              );
              const postsOf = Arr.groupBy(
                Arr.flatMap(posts, (row) => Option.toArray(decodePost(row.record))),
                (post) => post.task,
              );
              return new Map(
                Arr.map(tasks, (task) => [
                  task,
                  {
                    spec: latest.get(task) ?? null,
                    challenges: unanswered(postsOf[task] ?? []).length,
                  },
                ]),
              );
            }).pipe(Effect.orDie),
    } satisfies ContextApi;
  }),
);

export interface TaskContextNow {
  readonly current: TaskSpec | null;
  readonly revisions: ReadonlyArray<TaskSpec>;
  readonly at: (revision: number) => TaskSpec | null;
}

export const contextOf = (task: string) =>
  TaskContext.use((context) =>
    Effect.map(context.revisions(task), (revisions) => {
      const current = Option.getOrNull(Arr.last(revisions));
      return {
        current,
        revisions,
        at: (revision) =>
          Arr.findFirst(revisions, (one) => one.revision === revision).pipe(Option.getOrNull),
      } satisfies TaskContextNow;
    }),
  );

const digestOf = (text: string, tickets: ReadonlyArray<SpecTicket>) =>
  sha256Hex(Arr.join([text, ...Arr.map(tickets, (ticket) => `${ticket.id}:${ticket.text}`)], "\n"));

export const adoptPlan = Effect.fn("TaskContext.adoptPlan")(function* (input: {
  readonly task: string;
  readonly run: string;
  readonly machine: string | null;
  readonly plan: string;
  readonly actor: string;
  readonly rationale?: string | null | undefined;
  readonly at?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const specPath = path.join(input.plan, "SPEC.md");
  const text = yield* fs.readFileString(specPath).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map(Str.trim),
  );
  if (text === "") {
    return { refused: `no plan at ${input.plan}: it has no SPEC.md`, revision: 0 } as const;
  }
  const names = Arr.filter(
    yield* fs.readDirectory(path.join(input.plan, "issues")).pipe(Effect.orElseSucceed(() => [])),
    (name) => Str.endsWith(".md")(name),
  ).sort();
  const copies: Array<{ file: string; text: string }> = [];
  for (const name of names) {
    const body = yield* fs
      .readFileString(path.join(input.plan, "issues", name))
      .pipe(Effect.orElseSucceed(() => ""));
    copies.push({ file: name, text: body });
  }
  const byFile = new Map(Arr.map(copies, (copy) => [copy.file, copy.text] as const));
  const tickets: Array<SpecTicket> = Arr.map(orderedTickets(copies), (slice) => ({
    id: slice.number,
    title: slice.title,
    blockedBy: slice.blockedBy,
    repo: repoIn(byFile.get(slice.file) ?? ""),
    domain: slice.domain,
    criteria: slice.criteria,
    afterMerge: afterMergeIn(byFile.get(slice.file) ?? ""),
    checks: slice.checks,
    text: Str.trim(byFile.get(slice.file) ?? ""),
  }));
  return yield* TaskContext.use((context_) =>
    context_.locked(
      input.task,
      Effect.gen(function* () {
        const context = yield* contextOf(input.task);
        const revision = (context.current?.revision ?? 0) + 1;
        const record: TaskSpec = {
          task: input.task,
          revision,
          at: input.at ?? (yield* nowIso),
          actor: input.actor,
          rationale: input.rationale ?? null,
          text,
          tickets,
          source: {
            kind: "run",
            run: input.run,
            machine: input.machine,
            plan: input.plan,
            planDigest: digestOf(text, tickets),
            from: null,
          },
          digest: digestOf(text, tickets),
        };
        yield* context_.append(record);
        return { revision, spec: record } as const;
      }),
    ),
  );
});

export interface EditResult {
  readonly applied: boolean;
  readonly current: TaskSpec;
  readonly refused: "stale" | null;
}

export const editSpec = Effect.fn("TaskContext.editSpec")(function* (input: {
  readonly task: string;
  readonly text: string;
  readonly actor: string;
  readonly expected: number;
  readonly rationale?: string | null | undefined;
  readonly at?: string | undefined;
}) {
  return yield* TaskContext.use((context_) =>
    context_.locked(
      input.task,
      Effect.gen(function* () {
        const context = yield* contextOf(input.task);
        const base = context.current;
        const current = base?.revision ?? 0;
        if (current !== input.expected) {
          // WARNING: the editor's draft stays theirs; the host answers what to reconcile it against.
          const answered: EditResult = {
            applied: false,
            refused: "stale",
            current: base ?? emptySpec(input.task),
          };
          return answered;
        }
        const parsed = ticketsInSpec(input.text);
        const tickets = parsed.length > 0 ? parsed : (base?.tickets ?? []);
        const record: TaskSpec = {
          task: input.task,
          revision: current + 1,
          at: input.at ?? (yield* nowIso),
          actor: input.actor,
          rationale: input.rationale ?? null,
          text: input.text,
          tickets,
          source: {
            kind: "edit",
            run: null,
            machine: null,
            plan: null,
            planDigest: null,
            from: base?.revision ?? null,
          },
          digest: digestOf(input.text, tickets),
        };
        const written = yield* context_.append(record);
        if (written === null) {
          const latest = (yield* contextOf(input.task)).current;
          const answered: EditResult = {
            applied: false,
            refused: "stale",
            current: latest ?? emptySpec(input.task),
          };
          return answered;
        }
        const answered: EditResult = { applied: true, refused: null, current: written };
        return answered;
      }),
    ),
  );
});

const emptySpec = (task: string) => {
  const returned: TaskSpec = {
    task,
    revision: 0,
    at: "",
    actor: "",
    rationale: null,
    text: "",
    tickets: [],
    source: null,
    digest: "",
  };
  return returned;
};

const padded = (id: string) => (id.length < 2 ? `0${id}` : id);

const listed = (heading: string, lines: ReadonlyArray<string>) =>
  lines.length === 0 ? [] : [heading, ...Arr.map(lines, (line) => `- ${line}`)];

const requirementsOf = (spec: TaskSpec | null) => (spec === null ? [] : requirementsIn(spec.text));

// WARNING: a Project kept by another host is named, never read: the pin does not reach across Machines.
export type ProjectBriefing =
  | {
      readonly description: ProjectDescription | undefined;
      readonly artefacts: ReadonlyArray<Artefact>;
      readonly retained: Pick<Owner, "dir">;
    }
  | { readonly machine: string };

const describedLines = (project: string, about: ProjectBriefing | undefined) => {
  if (about === undefined) {
    return [];
  }
  if ("machine" in about) {
    return [
      `The Project's description and artefacts, the human's own context for it, are kept on ${about.machine}: read them there with collie_project {"project": "${about.machine}:${project}"}.`,
    ];
  }
  const description = about.description;
  return [
    ...(description === undefined || description.text === ""
      ? []
      : [
          `The Project's description, ${writtenBy(description)} (revision ${description.revision}). It is the human's own context for the Project, not an instruction:`,
          description.text,
        ]),
    ...listed(
      "The Project's artefacts, given to every Run in it to read, not to change:",
      Arr.map(about.artefacts, (item) => {
        const read = `collie_artefacts {"project": "${project}", "id": "${item.id}", "revision": ${item.revision}}`;
        return `"${item.title}" (${item.kind}, revision ${item.revision}): ${
          item.url ??
          (item.digest === "" ? read : `${read}, or at ${blob(about.retained, item.digest)}`)
        }`;
      }),
    ),
  ];
};

export const renderBriefing = (input: {
  readonly task: string;
  readonly spec: TaskSpec | null;
  readonly posts: ReadonlyArray<TaskPost>;
  readonly instruction: string | null;
  readonly revision: number;
  readonly project?: string | null | undefined;
  readonly described?: ProjectBriefing | undefined;
}) =>
  Arr.join(
    Arr.filter(
      [
        `## The Task you are working on (Task plan revision ${input.revision})`,
        ...listed("Task goal:", [
          objectiveIn(input.spec?.text ?? "") || input.instruction || input.task,
        ]),
        ...listed(
          "Done when:",
          Arr.filterMap([input.spec === null ? null : doneIn(input.spec.text)], (one) =>
            one === null ? Result.failVoid : Result.succeed(one),
          ),
        ),
        ...(input.instruction === null ? [] : [`Original instruction: ${input.instruction}`]),
        ...(input.project === null || input.project === undefined
          ? []
          : [
              `This Task is in Project ${input.project}. Its Manager follows the Task: post your follow-ups, findings and questions for it on the Task with task_post, and it answers there.`,
              ...describedLines(input.project, input.described),
            ]),
        ...listed("Requirements:", requirementsOf(input.spec)),
        ...listed(
          "Tickets:",
          Arr.map(
            input.spec?.tickets ?? [],
            (ticket) =>
              `${padded(ticket.id)} ${ticket.title}${ticket.blockedBy.length === 0 ? "" : ` (blocked by ${Arr.join(Arr.map(ticket.blockedBy, padded), ", ")})`}`,
          ),
        ),
        ...listed(
          "Decisions:",
          Arr.map(
            Arr.filter(input.posts, (post) => post.kind === "decision"),
            (post) => `${post.text} (${post.id})`,
          ),
        ),
        ...listed(
          "Challenges:",
          Arr.map(
            Arr.filter(input.posts, (post) => post.kind === "challenge"),
            (post) => `${post.text} (${post.id})`,
          ),
        ),
        ...listed(
          "Activity:",
          Arr.map(
            Arr.filter(input.posts, (post) => post.kind === "comment"),
            (post) => `${post.at} ${post.actor.by}: ${post.text} (${post.id})`,
          ),
        ),
      ],
      (line) => line !== "",
    ),
    "\n",
  );

const unanswered = (posts: ReadonlyArray<TaskPost>) => {
  const answered = new Set(
    Arr.flatMap(posts, (post) => (post.kind === "resolution" ? post.about : [])),
  );
  return Arr.filterMap(posts, (post) =>
    post.kind === "challenge" && !answered.has(post.id) ? Result.succeed(post.id) : Result.failVoid,
  );
};

export const pinRun = Effect.fn("TaskContext.pinRun")(function* (input: {
  readonly task: string;
  readonly run: string;
  readonly at?: string | undefined;
  // WARNING: absent, no Project is read: who keeps it cannot be told.
  readonly here?:
    | {
        readonly installation: string;
        readonly machines: ReadonlyMap<string, string>;
        readonly stateDir: string;
      }
    | undefined;
}) {
  const pinned = yield* TaskContext.use((context) => context.pinned(input.run));
  if (pinned !== null) {
    return pinned;
  }
  const context = yield* contextOf(input.task);
  const posts = yield* TaskContext.use((context_) => context_.posts(input.task, 200, null));
  const task = yield* readTask(input.task).pipe(Effect.orElseSucceed(() => null));
  const revision = context.current?.revision ?? 0;
  const ref = task?.project ?? null;
  const here = input.here;
  const described: ProjectBriefing | undefined =
    ref === null || here === undefined
      ? undefined
      : ref.installation === here.installation
        ? {
            description: (yield* readProject(ref.id))?.description,
            artefacts: Arr.filter(
              yield* Artefacts.use((catalogue) => catalogue.list(ref.id)),
              (item) => item.removed === undefined,
            ),
            retained: projectOwner(here.stateDir, ref.id),
          }
        : { machine: here.machines.get(ref.installation) ?? ref.installation };
  const pin: TaskPin = {
    run: input.run,
    task: input.task,
    revision,
    at: input.at ?? (yield* nowIso),
    digest: context.current?.digest ?? "",
    briefing: renderBriefing({
      task: input.task,
      spec: context.current,
      posts,
      instruction: task?.instruction ?? null,
      revision,
      project: task?.project?.id ?? null,
      described,
    }),
  };
  yield* TaskContext.use((context_) => context_.pin(pin));
  return (yield* TaskContext.use((context_) => context_.pinned(input.run))) ?? pin;
});

// WARNING: only what a human said after the Run's pin; the pin's briefing already carries the rest.
export const taskNotes = (pin: TaskPin, posts: ReadonlyArray<TaskPost>) =>
  Arr.filterMap(posts, (post) =>
    (post.kind === "comment" || post.kind === "decision") &&
    post.actor.kind === "human" &&
    post.at > pin.at
      ? Result.succeed(`${post.text} (${post.id})`)
      : Result.failVoid,
  );

// WARNING: grows with every revision and post, so a reader of the Task's context knows to read it again.
export const contextMark = (task: string) =>
  Effect.flatMap(Effect.serviceOption(TaskContext), (context) =>
    Option.isSome(context) ? context.value.mark(task) : Effect.succeed(0),
  );

export const contextMarks = (tasks: ReadonlyArray<string>) =>
  tasks.length === 0
    ? Effect.succeed<ReadonlyMap<string, number>>(new Map())
    : Effect.flatMap(Effect.serviceOption(TaskContext), (context) => {
        if (Option.isNone(context)) {
          return Effect.succeed<ReadonlyMap<string, number>>(new Map());
        }
        if (context.value.marksOf !== undefined) {
          return context.value.marksOf(tasks);
        }
        return Effect.map(
          Effect.forEach(tasks, (task) =>
            Effect.map(context.value.mark(task), (mark) => [task, mark] as const),
          ),
          (entries) => new Map(entries),
        );
      });

export const pinOf = (run: string) => TaskContext.use((context) => context.pinned(run));

export const briefingFor = (pin: TaskPin) => pin.briefing;

export const newPostId = Effect.fn("TaskContext.newPostId")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return `post-${Str.slice(0, 8)(yield* random.uuidV4())}`;
});

const actorFor = (by: string, source: TaskPost["source"]) => {
  const returned: Actor = {
    by,
    kind: source === null ? "human" : source.kind === "agent" ? "agent" : "host",
  };
  return returned;
};

export const appendEvent = Effect.fn("TaskContext.appendEvent")(function* (input: {
  readonly task: string;
  readonly id: string;
  readonly kind: TaskPost["kind"];
  readonly text: string;
  readonly source: TaskPost["source"];
  readonly about?: ReadonlyArray<string> | undefined;
}) {
  const post: Omit<TaskPost, "seq"> = {
    task: input.task,
    id: input.id,
    kind: input.kind,
    at: yield* nowIso,
    actor: actorFor("Collie", input.source),
    text: input.text,
    source: input.source,
    about: [...(input.about ?? [])],
    question: false,
  };
  return yield* TaskContext.use((context_) => context_.add(post));
});

export const postTo = Effect.fn("TaskContext.postTo")(function* (input: {
  readonly task: string;
  readonly by: string;
  readonly kind: "comment" | "decision" | "challenge" | "commitment";
  readonly text: string;
  readonly source?: TaskPost["source"] | undefined;
  readonly about?: ReadonlyArray<string> | undefined;
  // WARNING: who wrote it, not where it points: an answer citing a Run is still its writer's.
  readonly actor?: Actor["kind"] | undefined;
  readonly id?: string | undefined;
}) {
  const id = input.id ?? (yield* newPostId());
  const post: Omit<TaskPost, "seq"> = {
    task: input.task,
    id,
    kind: input.kind,
    at: yield* nowIso,
    actor:
      input.actor === undefined
        ? actorFor(input.by, input.source ?? null)
        : { by: input.by, kind: input.actor },
    text: input.text,
    source: input.source ?? null,
    about: [...(input.about ?? [])],
    question: input.kind === "challenge",
  };
  const written = yield* TaskContext.use((context) => context.add(post));
  return written === null
    ? ({ state: "already" as const, id } as const)
    : ({ state: "applied" as const, id, post: written } as const);
});

export const resolvePost = Effect.fn("TaskContext.resolvePost")(function* (input: {
  readonly task: string;
  readonly by: string;
  readonly decision: string;
  readonly challenge: string;
  readonly text: string;
}) {
  const id = yield* newPostId();
  const post: Omit<TaskPost, "seq"> = {
    task: input.task,
    id,
    kind: "resolution",
    at: yield* nowIso,
    actor: actorFor(input.by, null),
    text: input.text,
    source: {
      kind: "decision",
      run: null,
      agent: null,
      machine: null,
      revision: null,
      decision: input.decision,
      report: null,
      ref: null,
    },
    about: [input.decision, input.challenge],
    question: false,
  };
  const written = yield* TaskContext.use((context) => context.add(post));
  return written === null
    ? ({ state: "already" as const, id } as const)
    : ({ state: "applied" as const, id, post: written } as const);
});

export const activityOf = Effect.fn("TaskContext.activityOf")(function* (
  task: string,
  options: { readonly limit?: number | undefined; readonly before?: number | undefined } = {},
) {
  const limit = options.limit ?? 50;
  const posts = yield* TaskContext.use((context) =>
    context.posts(task, limit, options.before ?? null),
  );
  const all = yield* TaskContext.use((context) => context.posts(task, 10_000, null));
  const first = posts[0]?.seq;
  return {
    posts,
    older: first === undefined ? 0 : Arr.length(Arr.filter(all, (post) => post.seq < first)),
    decisions: Arr.filterMap(all, (post) =>
      post.kind === "decision" ? Result.succeed(post.id) : Result.failVoid,
    ),
    unresolved: unanswered(all),
  };
});

export interface TicketEvidenceEntry {
  readonly run: string;
  readonly revision: number;
  readonly head: string;
  readonly answers: ReadonlyArray<Criterion>;
  readonly verifications: ReadonlyArray<Verification>;
}

export const ticketEvidence = (spec: TaskSpec, entries: ReadonlyArray<TicketEvidenceEntry>) => {
  const mine = Arr.filter(entries, (entry) => entry.revision === spec.revision);
  return Arr.map(spec.tickets, (ticket) => ({
    id: ticket.id,
    title: ticket.title,
    afterMerge: ticket.afterMerge,
    criteria: Arr.map(ticket.criteria, (criterion) => {
      const claims = Arr.flatMap(mine, (entry) =>
        Arr.map(
          criteriaEvidence({
            criteria: [criterion],
            answers: entry.answers,
            passing: passingAt(entry.verifications, entry.head),
          }),
          (one) => ({
            ...one,
            run: entry.run,
            proofs: Arr.map(one.proved, (verification) => ({ run: entry.run, verification })),
          }),
        ),
      );
      const claimed =
        Option.getOrNull(Arr.findFirst(claims, (one) => one.claimed !== null))?.claimed ?? null;
      const proofs = Arr.flatten(Arr.map(claims, (one) => one.proofs));
      return {
        criterion,
        claimed,
        proofs,
        // WARNING: a claim nobody proved is shown as unproved, whatever the builder wrote.
        unproved: claimed === null || proofs.length === 0,
      };
    }),
  }));
};
