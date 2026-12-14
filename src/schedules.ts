import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import { hostname } from "node:os";
import {
  Cause,
  Clock,
  Context,
  Cron,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Result,
  Schedule as Retry,
  Schema,
  Semaphore,
  flow,
} from "effect";
import * as Activity from "effect/workflow/Activity";
import * as DurableClock from "effect/workflow/DurableClock";
import * as Workflow from "effect/workflow/Workflow";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import type { PlatformServices } from "./platform";
import { agentStartRefusal, hostOptions } from "./agent-start";
import { once, readAudit, recordAudit } from "./audit";
import type { ScheduledBy } from "./audit";
import type { RequestConflict } from "./board-model";
import { HostRefused, Started } from "./board-model";
import type { FrontDoor, Where } from "./board-model";
import { savedModules } from "./discovery";
import { forgetExecution, NEEDS_INPUT, REFUSED_INPUT, Registry, runDir } from "./engine";
import type { HostServices } from "./engine";
import type { PluginEnv } from "./env";
import { Herdr } from "./herdr";
import { managerTerminal } from "./manager";
import { CHECK_IN_WORKFLOW, wakeManager } from "./manager-wake";
import { reason } from "./naming";
import { freshTaskLabel } from "./tasknames";
import { projectsRoot } from "./projects";
import { epochMs } from "./time";
import type { Voice } from "./proposals";
import {
  OccurrenceOutcome,
  SCHEDULE_NAME,
  SCHEDULE_PROJECTS_ROOT,
  ScheduleChanged,
  ScheduleRecord,
  isoOf,
  nextOccurrence,
  onWake,
  parseSchedule,
} from "./schedule-model";
import type {
  LastOutcome,
  SavedStart,
  ScheduleChange,
  ScheduleEntry,
  ScheduleListing,
  ScheduleMachine,
} from "./schedule-model";

export const schedulesDir = (dir: string) => `${dir}/schedules`;
const trailOf = (dir: string, name: string) => `${schedulesDir(dir)}/${name}`;
const recordOf = (dir: string, name: string) => `${trailOf(dir, name)}/schedule.json`;
// WARNING: the last removal's request is kept, so a retry interrupted before its receipt finds it done.
const removedOf = (dir: string, name: string) => `${trailOf(dir, name)}/removed`;

const HERDR_WAIT = "1 minute";

export const ScheduleWorkflow = Workflow.make("Schedule", {
  payload: {
    name: Schema.String,
    epoch: Schema.String,
    occurrence: Schema.String,
    after: Schema.NullOr(Schema.String),
  },
  idempotencyKey: ({ name, epoch, occurrence }) => `${name}/${epoch}/${occurrence}`,
});

const Woke = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("end") }),
  Schema.Struct({ kind: Schema.Literal("start"), occurrence: Schema.String }),
]);

const RecordJson = Schema.fromJsonString(ScheduleRecord);
const decodeRecord = Schema.decodeUnknownEffect(RecordJson);
const encodeRecord = flow(Schema.encodeResult(RecordJson), Result.getOrThrow);
const asJson = flow(Schema.decodeUnknownResult(Schema.Json), Result.getOrThrow);

export type ScheduleAsker = Voice & {
  readonly origin: FrontDoor;
  readonly from?: Where | undefined;
};

export class Schedules extends Context.Service<
  Schedules,
  {
    readonly list: Effect.Effect<ScheduleListing>;
    readonly change: (
      change: ScheduleChange,
      request: string,
      by: ScheduleAsker,
    ) => Effect.Effect<ScheduleChanged, HostRefused | RequestConflict>;
  }
>()("collie/Schedules") {}

const refusedInput = (why: string) => new HostRefused({ reason: `${REFUSED_INPUT}: ${why}` });

const upcoming = (record: ScheduleRecord) =>
  record.pending !== null &&
  (record.last === null || epochMs(record.pending) > epochMs(record.last.occurrence))
    ? record.pending
    : null;

const CHECK_IN_REFUSED = {
  held: "the Manager held it",
  paused: "the Manager is paused",
  quiet: "quiet hours",
  gone: "the Project is archived or gone",
} as const;

const hostZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export const schedulesLayer = (options: {
  readonly dir: string;
  readonly env: PluginEnv;
  readonly installation: string;
  readonly seconds: boolean;
}) =>
  Layer.effect(Schedules)(
    Effect.gen(function* () {
      const { dir, env } = options;
      const fs = yield* FileSystem.FileSystem;
      const registry = yield* Registry;
      const hosted = yield* Effect.context<HostServices | PlatformServices>();
      const scope = yield* Effect.scope;
      const machine: ScheduleMachine = { installation: options.installation, hostname: hostname() };
      // WARNING: one writer of the records at a time: a change and an occurrence both read and write them.
      const writing = yield* Semaphore.make(1);

      const read = (name: string) =>
        fs.readFileString(recordOf(dir, name)).pipe(
          Effect.flatMap(decodeRecord),
          Effect.orElseSucceed(() => null),
        );
      const write = (record: ScheduleRecord) =>
        Effect.gen(function* () {
          const file = recordOf(dir, record.name);
          yield* fs.makeDirectory(trailOf(dir, record.name), { recursive: true });
          yield* fs.writeFileString(`${file}.tmp`, encodeRecord(record));
          yield* fs.rename(`${file}.tmp`, file);
        }).pipe(Effect.orDie);
      const update = (name: string, change: (record: ScheduleRecord) => ScheduleRecord) =>
        writing.withPermits(1)(
          Effect.flatMap(read(name), (record) =>
            record === null
              ? Effect.succeed(null)
              : Effect.as(write(change(record)), change(record)),
          ),
        );
      const cronOf = (record: ScheduleRecord) =>
        Result.getOrUndefined(parseSchedule(record.cron, record.tz, { seconds: options.seconds }));
      const now = Clock.currentTimeMillis;

      const startExecution = (payload: typeof ScheduleWorkflow.payloadSchema.Type) =>
        ScheduleWorkflow.execute(payload, { discard: true }).pipe(
          Effect.updateContext((context: Context.Context<WorkflowEngine.WorkflowEngine>) =>
            Context.omit(WorkflowEngine.WorkflowInstance)(context),
          ),
          Effect.provideContext(hosted),
          Effect.asVoid,
        );

      const statusOf = (run: string) =>
        registry.view(run).pipe(Effect.map((view) => view?.status.status ?? "unknown"));

      const entryOf = Effect.fn("Schedules.entryOf")(function* (record: ScheduleRecord) {
        let last: ScheduleEntry["last"] = null;
        if (record.last !== null) {
          const outcome = record.last.outcome;
          let said: LastOutcome;
          if (outcome.kind === "started") {
            const status = yield* statusOf(outcome.run);
            said = {
              kind:
                status === "complete" || status === "failed" || status === "ended"
                  ? "run"
                  : "waiting-for-run",
              run: outcome.run,
              status,
            };
          } else if (outcome.kind === "woke") {
            said = { kind: "run", run: outcome.terminal, status: "woke" };
          } else {
            said = outcome;
          }
          last = { occurrence: record.last.occurrence, outcome: said };
        }
        return {
          machine,
          name: record.name,
          workflow: record.start.workflow,
          checkout: record.start.workspace,
          cron: record.cron,
          tz: record.tz,
          paused: record.paused,
          start: record.start,
          added: record.added,
          next: record.paused ? null : upcoming(record),
          last,
        } satisfies ScheduleEntry;
      });

      const list = Effect.gen(function* () {
        const names = yield* fs
          .readDirectory(schedulesDir(dir))
          .pipe(Effect.orElseSucceed(() => Arr.empty<string>()));
        const entries: Array<ScheduleEntry> = [];
        for (const name of names.sort()) {
          const record = yield* read(name);
          if (record !== null) {
            entries.push(yield* entryOf(record));
          }
        }
        return { machine, schedules: entries };
      });

      const placed = Effect.fn("Schedules.placed")(function* (start: SavedStart) {
        const atRoot = start.workspace === SCHEDULE_PROJECTS_ROOT;
        const root = atRoot
          ? (yield* projectsRoot(env).pipe(
              Effect.mapError(() => refusedInput("this Machine has no Projects root")),
            )).path
          : undefined;
        const project = root ?? start.workspace;
        const split = hostOptions({ json: {}, text: start.inputs });
        return {
          project,
          root,
          text: split.input.text,
          options: { ...split.options, workspace: start.workspace },
        };
      });

      const checkStart = Effect.fn("Schedules.checkStart")(function* (
        start: SavedStart,
        request: string,
      ) {
        if (Str.trim(start.workspace) === "") {
          return yield* new HostRefused({
            reason: `${NEEDS_INPUT}: a Schedule names its checkout: an absolute path, or ${SCHEDULE_PROJECTS_ROOT}`,
          });
        }
        if (
          start.workspace !== SCHEDULE_PROJECTS_ROOT &&
          !pipe_(start.workspace, Str.startsWith("/"))
        ) {
          return yield* refusedInput(
            `workspace: "${start.workspace}" is neither an absolute path nor ${SCHEDULE_PROJECTS_ROOT}`,
          );
        }
        if ("workspace" in start.inputs) {
          return yield* refusedInput(
            "the checkout is the start's workspace, not one of its Inputs",
          );
        }
        const where = yield* placed(start);
        const saved = yield* savedModules({ ...env, cwd: where.project });
        const fault = Option.getOrUndefined(
          Arr.findFirst(saved.problems, (one) => one.id === start.workflow),
        );
        if (fault !== undefined) {
          return yield* refusedInput(`${fault.path}: ${fault.message}`);
        }
        const entry = Option.getOrUndefined(
          Arr.findFirst(saved.entries, (one) => one.id === start.workflow),
        );
        if (entry === undefined) {
          return yield* refusedInput(
            `no workflow "${start.workflow}" is saved for ${where.project}`,
          );
        }
        const missing = yield* agentStartRefusal(
          { ...env, cwd: where.project },
          entry,
          { json: {}, text: where.text },
          { named: where.project, fix: "" },
        );
        if (missing !== null) {
          return yield* new HostRefused({ reason: `${NEEDS_INPUT}: ${missing.error.message}` });
        }
        const generation = yield* registry.resolve({ project: where.project, id: start.workflow });
        yield* registry.check({
          generation,
          request,
          project: where.project,
          input: {},
          text: where.text,
          root: where.root,
          options: where.options,
          verify: start.verify,
        });
      }, Effect.provideContext(hosted));

      const startSaved = Effect.fn("Schedules.startSaved")(function* (
        start: SavedStart,
        by: ScheduledBy,
      ) {
        const request = `schedule:${by.name}:${by.occurrence}`;
        const where = yield* placed(start);
        const generation = yield* registry.resolve({ project: where.project, id: start.workflow });
        const admitted = yield* registry.start({
          generation,
          request,
          project: where.project,
          input: {},
          text: where.text,
          root: where.root,
          options: where.options,
          taskLabel: yield* freshTaskLabel(
            { ...env, cwd: where.project },
            {
              workflow: start.workflow,
              inputs: where.text,
              goal: pipe_(by.name, Str.replaceAll(/[-_]+/g, " ")),
            },
          ),
          verify: start.verify,
          handsOver: true,
        });
        const trail = runDir(dir, admitted.runId);
        const recorded = Arr.some(
          yield* readAudit(trail).pipe(Effect.orElseSucceed(() => [])),
          (line) => line.request === request,
        );
        if (!recorded) {
          yield* recordAudit(trail, {
            operation: "start",
            request,
            origin: "schedule",
            schedule: by,
            result: Started,
            value: admitted,
          }).pipe(Effect.orDie);
        }
        return admitted.runId;
      }, Effect.provideContext(hosted));

      const herdrAnswers = (name: string, occurrence: string) =>
        new Herdr(env).agentList().pipe(
          Effect.tapError(() =>
            update(name, (record) => ({
              ...record,
              last: { occurrence, outcome: { kind: "waiting-for-herdr" } },
            })),
          ),
          Effect.retry({ schedule: Retry.spaced(options.seconds ? "1 second" : HERDR_WAIT) }),
          Effect.provideContext(hosted),
          Effect.orDie,
        );

      const checkIn = (project: string) =>
        wakeManager(env, project, "check-in").pipe(Effect.provideContext(hosted));

      const startOccurrence = Effect.fn("Schedules.startOccurrence")(function* (
        name: string,
        epoch: string,
        occurrence: string,
      ) {
        yield* herdrAnswers(name, occurrence);
        const refused = (why: string) => ({ kind: "refused" as const, reason: why });
        // WARNING: held from the read to the recorded Run, so a pause, resume or removal lands wholly before or after it.
        return yield* writing.withPermits(1)(
          Effect.gen(function* () {
            const record = yield* read(name);
            if (record === null) {
              return refused("the Schedule was removed");
            }
            if (record.epoch !== epoch) {
              return refused("the Schedule was resumed");
            }
            if (record.paused) {
              const outcome = refused("the Schedule was paused");
              yield* write({ ...record, last: { occurrence, outcome } });
              return outcome;
            }
            const project = record.start.inputs.project ?? "";
            const outcome: OccurrenceOutcome =
              record.start.workflow === CHECK_IN_WORKFLOW
                ? yield* checkIn(project).pipe(
                    Effect.map((woke) =>
                      woke === "woke"
                        ? { kind: "woke" as const, terminal: managerTerminal(project) }
                        : refused(CHECK_IN_REFUSED[woke]),
                    ),
                  )
                : yield* startSaved(record.start, { name, occurrence }).pipe(
                    Effect.map((run) => ({ kind: "started" as const, run })),
                    Effect.catch((failure) =>
                      Effect.succeed(
                        refused("reason" in failure ? failure.reason : reason(failure)),
                      ),
                    ),
                  );
            yield* write(
              outcome.kind === "started"
                ? {
                    ...record,
                    last: { occurrence, outcome },
                    lastRun: outcome.run,
                    running: outcome.run,
                  }
                : { ...record, last: { occurrence, outcome } },
            );
            return outcome;
          }),
        );
      });

      // WARNING: a chain a resume left waiting hands the new epoch its first occurrence, with no catch-up.
      const recordOccurrence = Effect.fn("Schedules.recordOccurrence")(function* (
        payload: typeof ScheduleWorkflow.payloadSchema.Type,
        occurrence: string,
        outcome: OccurrenceOutcome,
      ) {
        yield* once(
          trailOf(dir, payload.name),
          {
            operation: "occurrence",
            request: `schedule:${payload.name}:${occurrence}`,
            origin: "schedule",
            schedule: { name: payload.name, occurrence },
            asked: { epoch: payload.epoch, due: payload.occurrence },
            result: OccurrenceOutcome,
          },
          Effect.succeed(outcome),
        ).pipe(Effect.orDie);
        const at = yield* now;
        const run = outcome.kind === "started" ? outcome.run : null;
        return yield* writing.withPermits(1)(
          Effect.gen(function* () {
            const record = yield* read(payload.name);
            if (record === null) {
              return null;
            }
            const own = record.epoch === payload.epoch;
            const handedOver = !own && run !== null && record.running === run;
            const cron = cronOf(record);
            const chosen =
              record.paused || cron === undefined || !(own || handedOver)
                ? null
                : isoOf(nextOccurrence(cron, own ? epochMs(occurrence) : at, at));
            yield* write({
              ...record,
              pending: own || handedOver ? chosen : record.pending,
              running: run !== null && record.running === run ? null : record.running,
            });
            return chosen === null ? null : { epoch: record.epoch, occurrence: chosen };
          }),
        );
      });

      const forgetFinished = (payload: typeof ScheduleWorkflow.payloadSchema.Type) =>
        Effect.gen(function* () {
          const execution = yield* ScheduleWorkflow.executionId(payload);
          if (Option.isNone(yield* ScheduleWorkflow.poll(execution))) {
            return;
          }
          yield* forgetExecution(ScheduleWorkflow._tag, execution);
        }).pipe(Effect.provideContext(hosted), Effect.ignore);

      yield* Layer.buildWithScope(
        ScheduleWorkflow.toLayer((payload) =>
          Effect.gen(function* () {
            const due = epochMs(payload.occurrence);
            yield* DurableClock.sleep({
              name: "occurrence",
              duration: Duration.millis(Math.max(0, due - (yield* Clock.currentTimeMillis))),
              // WARNING: every wake-up is the persisted clock, however near the occurrence.
              inMemoryThreshold: Duration.zero,
            });
            const woke = yield* Activity.make({
              name: "wake",
              success: Woke,
              execute: Effect.gen(function* () {
                const record = yield* read(payload.name);
                const cron = record === null ? undefined : cronOf(record);
                const decided =
                  cron === undefined
                    ? ({ _tag: "end" } as const)
                    : onWake({
                        cron,
                        schedule: record,
                        epoch: payload.epoch,
                        occurrence: epochMs(payload.occurrence),
                        now: yield* now,
                      });
                return decided._tag === "end"
                  ? { kind: "end" as const }
                  : { kind: "start" as const, occurrence: isoOf(decided.occurrence) };
              }),
            });
            if (woke.kind === "end") {
              return;
            }
            const outcome = yield* Activity.make({
              name: "start",
              success: OccurrenceOutcome,
              execute: startOccurrence(payload.name, payload.epoch, woke.occurrence),
            });
            // WARNING: on this execution's own fiber, so the Run's end wakes it; a suspension passes through.
            if (outcome.kind === "started") {
              yield* registry.result(outcome.run).pipe(
                Effect.catch(() => Effect.void),
                Effect.catchDefect(() => Effect.void),
              );
            }
            // WARNING: decided once, so a replay starts the same execution rather than a later one.
            const next = yield* Activity.make({
              name: "record",
              success: Schema.NullOr(
                Schema.Struct({ epoch: Schema.String, occurrence: Schema.String }),
              ),
              execute: recordOccurrence(payload, woke.occurrence, outcome),
            });
            if (next !== null) {
              yield* startExecution({
                name: payload.name,
                ...next,
                after: next.epoch === payload.epoch ? payload.occurrence : null,
              });
            }
            if (payload.after !== null) {
              yield* forgetFinished({ ...payload, occurrence: payload.after });
            }
          }),
        ),
        scope,
      );

      const change = (change: ScheduleChange, request: string, by: ScheduleAsker) =>
        Effect.gen(function* () {
          if (!SCHEDULE_NAME.test(change.name)) {
            return yield* refusedInput(
              `"${change.name}" is not a Schedule's name: lowercase letters, digits and hyphens, at most 40`,
            );
          }
          return yield* once(
            trailOf(dir, change.name),
            {
              operation: change.change,
              request,
              ...by,
              asked: asJson(change),
              result: ScheduleChanged,
            },
            writing.withPermits(1)(apply(change, request)),
          );
        }).pipe(Effect.provideContext(hosted));

      const apply = Effect.fn("Schedules.apply")(function* (
        change: ScheduleChange,
        request: string,
      ) {
        const record = yield* read(change.name);
        const done = (schedule: ScheduleRecord | null) =>
          Effect.map(
            schedule === null ? Effect.succeed<ScheduleEntry | null>(null) : entryOf(schedule),
            (entry) => ({
              machine,
              change: change.change,
              name: change.name,
              schedule: entry,
            }),
          );
        if (change.change === "remove") {
          const removals = yield* fs
            .readFileString(removedOf(dir, change.name))
            .pipe(Effect.orElseSucceed(() => ""));
          const removed = Option.getOrUndefined(
            Option.map(
              Option.fromNullishOr(
                Option.getOrUndefined(
                  Arr.findFirst(Str.split(removals, "\n"), (line) =>
                    pipe_(line, Str.startsWith(`${request} `)),
                  ),
                ),
              ),
              (present) => pipe_(present, Str.slice(request.length + 1)),
            ),
          );
          if (removed !== undefined && removed !== record?.added) {
            return yield* done(null);
          }
        }
        // WARNING: this request's own write, from an attempt that stopped before its receipt.
        if (record !== null && record.epoch === request && change.change !== "pause") {
          return yield* done(record);
        }
        if (change.change === "add") {
          if (record !== null) {
            return yield* refusedInput(
              `a Schedule called "${change.name}" is already on this Machine; remove it first`,
            );
          }
          const tz = change.tz ?? hostZone();
          const cron = parseSchedule(change.cron, tz, { seconds: options.seconds });
          if (Result.isFailure(cron)) {
            return yield* refusedInput(cron.failure);
          }
          if (change.start.workflow !== CHECK_IN_WORKFLOW) {
            yield* checkStart(change.start, request);
          }
          const at = yield* now;
          const added: ScheduleRecord = {
            name: change.name,
            cron: change.cron,
            tz,
            start: change.start,
            paused: change.paused,
            added: isoOf(at),
            epoch: request,
            pending: change.paused ? null : isoOf(Cron.next(cron.success, at).getTime()),
            last: null,
            lastRun: null,
            running: null,
          };
          yield* write(added);
          if (added.pending !== null) {
            yield* startExecution({
              name: added.name,
              epoch: added.epoch,
              occurrence: added.pending,
              after: null,
            });
          }
          return yield* done(added);
        }
        if (record === null) {
          return yield* refusedInput(`no Schedule called "${change.name}" is on this Machine`);
        }
        if (change.added !== undefined && change.added !== record.added) {
          return yield* new HostRefused({
            reason: `invalid_state: "${change.name}" is not the Schedule added at ${change.added}; it was added again at ${record.added}`,
          });
        }
        if (
          change.change !== "remove" &&
          change.toggled !== undefined &&
          change.toggled !== record.toggled
        ) {
          return yield* new HostRefused({
            reason: `invalid_state: "${change.name}" was paused or resumed again since`,
          });
        }
        if (change.change === "remove") {
          yield* fs
            .writeFileString(removedOf(dir, change.name), `${request} ${record.added}\n`, {
              flag: "a",
            })
            .pipe(Effect.orDie);
          yield* fs.remove(recordOf(dir, change.name)).pipe(Effect.orDie);
          return yield* done(null);
        }
        if (change.change === "pause") {
          if (record.paused) {
            return yield* new HostRefused({
              reason: `invalid_state: "${change.name}" is already paused`,
            });
          }
          const paused = { ...record, paused: true, toggled: request };
          yield* write(paused);
          return yield* done(paused);
        }
        if (!record.paused) {
          return yield* new HostRefused({
            reason: `invalid_state: "${change.name}" is not paused`,
          });
        }
        const cron = cronOf(record);
        if (cron === undefined) {
          return yield* refusedInput(`"${record.cron}" no longer reads as a cron expression here`);
        }
        const at = yield* now;
        const pending = record.running === null ? isoOf(nextOccurrence(cron, at, at)) : null;
        const resumed = { ...record, paused: false, epoch: request, pending, toggled: request };
        yield* write(resumed);
        if (pending !== null) {
          yield* startExecution({
            name: record.name,
            epoch: request,
            occurrence: pending,
            after: null,
          });
        }
        return yield* done(resumed);
      });

      const handedOverAndLost = (record: ScheduleRecord) =>
        Effect.gen(function* () {
          const cron = cronOf(record);
          if (record.running === null || cron === undefined) {
            return null;
          }
          const status = yield* statusOf(record.running);
          if (status !== "complete" && status !== "failed") {
            return null;
          }
          const at = yield* now;
          const pending = isoOf(nextOccurrence(cron, at, at));
          yield* update(record.name, (now) => ({ ...now, pending, running: null }));
          return pending;
        });

      // WARNING: keyed, so running it again is a no-op unless the engine lost the execution.
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const names = yield* fs
            .readDirectory(schedulesDir(dir))
            .pipe(Effect.orElseSucceed(() => []));
          for (const name of names) {
            const record = yield* read(name);
            if (record === null || record.paused) {
              continue;
            }
            const pending = record.pending ?? (yield* handedOverAndLost(record));
            if (pending === null) {
              continue;
            }
            yield* startExecution({
              name,
              epoch: record.epoch,
              occurrence: pending,
              after: null,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  `Schedule ${name} was not taken up again: ${Cause.pretty(cause)}`,
                ),
              ),
            );
          }
        }),
      );

      return Schedules.of({ list, change });
    }),
  );
