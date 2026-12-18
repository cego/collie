import * as Arr from "effect/Array";
import { Effect, Option, Schema, Stream } from "effect";
import { recordFlow } from "./record";
import { REFUSED_INPUT, terminalStatus, Registry, runDir } from "./engine";
import { changingFindings, findingsWithStatus, setFinding } from "./finding-status";
import { FindingDisposition } from "./board-model";
import { CardRows } from "./card-rows";
import { onSyncedRevisions } from "./module-revisions";
import { REQUESTABLE } from "./outcome";
import { descendantsOf } from "./usage-ledger-model";
import { scrub, scrubJson } from "./redact";
import { amend, verificationGrant, updateIntent, propagate as propagateIntent } from "./intent";
import { ChangedIntent } from "./intent-model";
import { discover, searchPath } from "./discovery";
import { readFinishedTasks, readTaskContext, readTaskRuns, taskEvidence } from "./task-record";
import { readTaskChanges } from "./task-changes";
import { readDefinitions } from "./authoring";
import { once, readAudit, trimAudit } from "./audit";
import { managerReport } from "./manager-wake";
import { logPage } from "./manager-log";
import { taskFlowOf } from "./board";
import {
  Disposition,
  Seen,
  HostRefused,
  NewsBatch,
  PaneAt,
  RequestConflict,
  Started,
  SteerOutcome,
} from "./board-model";
import { recordDisposition, refRuns } from "./disposition";
import { readSeen, recordSeen } from "./seen";
import {
  NEWS_TRAIL,
  newsPath,
  newsTrail,
  pending as pendingNews,
  read as readNews,
  settle as settleNews,
} from "./news";
import { evaluationDeps } from "./evaluator";
import { steer } from "./operations";
import {
  appendLine,
  deliveriesOf,
  readLedger,
  reconcile as reconcileDelivery,
  machineHerd,
} from "./steering";
import { actorName, voiceOf } from "./proposals";
import { followUpField, startIn } from "./run-actions";
import { projectRepositories, projectsRoot } from "./projects";
import { readSharedBranches } from "./shared-branches";
import { projectSuggestions } from "./suggestions";
import { projectBacklog, suggestFinished } from "./backlog";
import { VerifySpecSchema } from "./verify-spec";
import { registeredForRuns } from "./registry";
import { readTask } from "./task";
import { listProjects } from "./project";
import { nowIso } from "./time";
import { reason } from "./naming";
import { machineName } from "./peers";
import { readLaunches } from "./launches";
import { factsOfView, newestFirst, settled } from "./runs";
import type { RunFacts } from "./runs";
import { focusPane, liveHerds } from "./herds";

import { SteerUnanswered, fromText, outcomeSaying, saying, toText } from "./host-rpcs";
import { isHerdName, newsOwner } from "./host-handlers-context";
import type { FrontDoorContext, FrontDoorHandlerMap } from "./host-handlers-context";

export const steeringHandlers = (ctx: FrontDoorContext) => {
  const {
    dir,
    installation,
    registry,
    hosted,
    facts,
    env,
    herdr,
    bun,
    shared,
    taskRuns,
    artefacts,
    seeing,
    record,
    doorOf,
    askerOf,
    whoOf,
    controls,
    askerEnv,
    trail,
    askersHerd,
    fresh,
    attachedFor,
    known,
    disposedOn,
    localSuccessorOn,
    successorOn,
    plainly,
    progressFor,
  } = ctx;
  return {
    workflows: ({ project }) =>
      Effect.gen(function* () {
        const resolved = yield* startIn(env, project);
        if ("error" in resolved) {
          return yield* new HostRefused({ reason: resolved.error });
        }
        const where = resolved.where;
        if (where !== null && "error" in where) {
          return yield* new HostRefused({ reason: where.error });
        }
        const at = resolved.atRoot
          ? (yield* projectsRoot(env)).path
          : (where?.found.cwd ?? env.cwd);
        return yield* onSyncedRevisions(
          discover(
            searchPath({
              pluginRoot: env.pluginRoot,
              userDir: env.userDir,
              project: at,
            }),
          ),
        ).pipe(
          Effect.map(({ entries }) =>
            Arr.map(entries, ({ id, title, description, inputs }) => ({
              id,
              title,
              description,
              inputs: Arr.map(
                Arr.filter(inputs, (one) => one.strategy !== "internal"),
                ({ name, required, schema, strategy }) =>
                  strategy === null || strategy === undefined
                    ? { name, required, schema }
                    : { name, required, schema, strategy },
              ),
            })),
          ),
        );
      }).pipe(
        Effect.mapError((cause) =>
          Schema.is(HostRefused)(cause) ? cause : new HostRefused({ reason: reason(cause) }),
        ),
        Effect.provideContext(bun),
      ),
    taskContext: ({ task, revision, before, limit, compare }) =>
      readTaskContext({
        task,
        stateDir: dir,
        revision,
        before,
        limit,
        compare,
      }).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
        Effect.provideService(Registry, registry),
      ),
    taskRuns: ({ task, before, limit }) =>
      Effect.gen(function* () {
        const read = yield* readTaskRuns({
          installation,
          machine: env.machine ?? machineName(),
          runs: registry.scoped({ _tag: "task", task }).pipe(Effect.map(Arr.map(shared.factsOf))),
          known: (runs) =>
            registry
              .scoped({ _tag: "runs", runs })
              .pipe(Effect.map(Arr.map((view) => shared.factsOf(view).id))),
          evidence: (run) => Effect.map(artefacts.cached(run), (read) => read.items),
          task,
          before,
          limit,
        });
        if (read === null) {
          return null;
        }
        if (read.page.length > 0) {
          const archive = yield* CardRows.use((rows) => rows.archiveOf([task]));
          if (archive.get(task)?.archived != null) {
            yield* artefacts.scheduleDiscovery(read.page).pipe(Effect.forkIn(controls));
          }
        }
        return read.record;
      }).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
      ),
    taskRunEvidence: ({ runs }) =>
      artefacts.changed(runs).pipe(
        Stream.merge(
          Stream.fromEffectDrain(
            Effect.gen(function* () {
              const facts: Array<RunFacts> = [];
              for (const run of runs) {
                const view = yield* registry.view(run);
                if (view !== null) {
                  facts.push(shared.factsOf(view));
                }
              }
              const tasks = [
                ...new Set(Arr.flatMap(facts, (run) => (run.task === null ? [] : [run.task]))),
              ];
              const archive = yield* CardRows.use((rows) => rows.archiveOf(tasks));
              yield* artefacts.follow(
                Arr.filter(
                  facts,
                  (run) => run.task !== null && archive.get(run.task)?.archived != null,
                ),
              );
            }).pipe(Effect.provideContext(bun)),
          ),
        ),
        Stream.debounce("100 millis"),
        Stream.mapEffect(() =>
          Effect.forEach(
            runs,
            (run) =>
              Effect.map(artefacts.cached({ id: run }), ({ items }) => ({
                run,
                evidence: taskEvidence(items),
              })),
            { concurrency: 4 },
          ),
        ),
      ),
    taskChanges: ({ task }) =>
      readTaskChanges({
        installation,
        runs: registry.scoped({ _tag: "task", task }).pipe(Effect.map(Arr.map(shared.factsOf))),
        task,
      }).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
      ),
    projectRepositories: () =>
      listProjects.pipe(
        Effect.flatMap((projects) => projectRepositories(env, projects)),
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
      ),
    sharedBranches: ({ project }) =>
      Effect.gen(function* () {
        const found = Arr.findFirst(yield* listProjects, (one) => one.id === project);
        if (Option.isNone(found)) {
          return yield* Effect.fail(`No Project "${project}" here.`);
        }
        return {
          project,
          branches: yield* readSharedBranches(env, found.value, (yield* shared.latest).views),
        };
      }).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
      ),
    projectSuggestions: () =>
      projectSuggestions(env).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
      ),
    projectBacklog: ({ project, after }) =>
      projectBacklog(env, project, after, taskRuns, (id, link, finishing, unjudged, refs) =>
        suggestFinished(env, id, link, finishing, unjudged, refs).pipe(Effect.provideContext(bun)),
      ).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
      ),
    finishedTasks: ({ project, q, before, limit }) =>
      readFinishedTasks({ installation, project, q, before, limit }).pipe(
        Effect.provideContext(bun),
      ),
    definitions: () =>
      readDefinitions(env).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
      ),
    changeIntent: ({ runId, change: given, propagate: spread, request, expected }, { client }) => {
      const scrubbed =
        given.kind === "set-goal" || given.kind === "add-constraint"
          ? scrubJson(given)
          : { value: given, removed: [] };
      const change = scrubbed.value;
      return plainly(
        Effect.gen(function* () {
          const edit = Effect.gen(function* () {
            const view = yield* registry.view(runId);
            if (view === null) {
              return yield* new HostRefused({
                reason: `No Run "${runId}".`,
              });
            }
            if (change.kind === "set-outcome") {
              const asked = change.outcome;
              if (asked !== null && !REQUESTABLE.includes(asked)) {
                return yield* new HostRefused({
                  reason: `${REFUSED_INPUT}: "${asked}" is not an outcome; a Run is held to one of ${Arr.join(REQUESTABLE, ", ")}`,
                });
              }
              const fixed = Option.getOrNull(
                yield* registry
                  .resolve({ project: view.project, id: view.workflow })
                  .pipe(Effect.option),
              )?.fixedOutcome;
              if (fixed !== null && fixed !== undefined) {
                return yield* new HostRefused({
                  reason: `${REFUSED_INPUT}: "${view.workflow}" always proves ${fixed}`,
                });
              }
            }
            const by = { ...whoOf(client), requestId: request };
            const approved =
              change.kind === "verification"
                ? yield* once(
                    trail(runId),
                    {
                      operation: "grant",
                      request,
                      ...whoOf(client),
                      asked: {
                        name: change.name,
                        command: fromText(toText(change.command)),
                      },
                      result: Schema.Array(VerifySpecSchema),
                    },
                    registry.grant({
                      runId,
                      name: change.name,
                      command: change.command,
                    }),
                  )
                : undefined;
            const updated = yield* updateIntent(runDir(env.stateDir, runId), (current) =>
              Effect.gen(function* () {
                if (current === null) {
                  return null;
                }
                if (expected !== undefined && current.version !== expected) {
                  return yield* new HostRefused({
                    reason: `the Intent is v${current.version}, not v${expected}`,
                  });
                }
                const recorded =
                  change.kind === "verification"
                    ? Option.getOrUndefined(
                        Arr.findFirst(
                          yield* readAudit(trail(runId)),
                          (one) => one.request === request,
                        ),
                      )
                    : undefined;
                const amendedBy = recorded?.actor ?? by;
                if (
                  change.kind === "verification" &&
                  Arr.some(current.history, (one) => one.by === actorName(amendedBy))
                ) {
                  return null;
                }
                const wanted =
                  change.kind === "verification"
                    ? verificationGrant(current, change.name, change.command)
                    : change;
                const amended = amend(
                  current,
                  wanted,
                  actorName(amendedBy),
                  yield* nowIso,
                  voiceOf(amendedBy),
                );
                return amended === current ? null : amended;
              }),
            ).pipe(Effect.result);
            if (updated._tag === "Failure") {
              if (approved === undefined) {
                return yield* new HostRefused({
                  reason: Schema.is(HostRefused)(updated.failure)
                    ? updated.failure.reason
                    : reason(updated.failure),
                });
              }
              return {
                version: null,
                propagated: [],
                approved,
                warning: `The grant holds, but intent show will not list it: ${reason(updated.failure)}`,
              };
            }
            const next = updated.success;
            if (next === null && change.kind !== "verification") {
              return yield* new HostRefused({
                reason: `Run "${runId}" has no Intent to amend.`,
              });
            }
            const propagated: Array<string> = [];
            if (spread && next !== null) {
              for (const child of Arr.filter(
                yield* registry.scoped({ _tag: "children", parent: runId }),
                (view) => !terminalStatus(view.status),
              )) {
                yield* updateIntent(runDir(env.stateDir, child.runId), (current) => {
                  if (current === null) {
                    return Effect.succeed(null);
                  }
                  const carried = propagateIntent(next, current);
                  propagated.push(
                    `  ${child.runId}: propagated${carried.conflicts.length ? ` (${Arr.join(carried.conflicts, "; ")})` : ""}`,
                  );
                  return Effect.succeed(carried.intent);
                }).pipe(
                  Effect.catchTag("IntentUnreadable", () => Effect.void),
                  Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
                );
              }
            }
            const answer = { version: next?.version ?? null, propagated };
            return approved === undefined ? answer : { ...answer, approved };
          }).pipe(Effect.map(saying(scrubbed.removed)));
          return yield* change.kind === "verification"
            ? edit
            : once(
                trail(runId),
                {
                  operation: `intent-${change.kind}`,
                  request,
                  ...whoOf(client),
                  asked: { runId, change, propagate: spread },
                  result: ChangedIntent,
                },
                edit,
              );
        }),
      );
    },
    settleDelivery: ({ runId, delivery, as, request }, { client }) =>
      plainly(
        once(
          trail(runId),
          {
            operation: "settle-delivery",
            request,
            ...whoOf(client),
            asked: { delivery, as },
            result: Schema.Json,
          },
          Effect.gen(function* () {
            const found = Option.getOrUndefined(
              Arr.findFirst(yield* deliveriesOf(runId), (one) => one.id === delivery),
            );
            if (!found) {
              return yield* new HostRefused({
                reason: `${REFUSED_INPUT}: no delivery "${delivery}" for this Run`,
              });
            }
            const settled = reconcileDelivery(
              yield* readLedger(found.incarnation),
              delivery,
              as,
              actorName({ ...whoOf(client), requestId: request }),
              yield* nowIso,
            );
            if ("error" in settled) {
              return yield* new HostRefused({
                reason: `${REFUSED_INPUT}: ${settled.error}`,
              });
            }
            yield* appendLine(settled);
            facts?.tell({ runs: [runId], agents: [] });
            return fromText(toText(settled));
          }),
        ),
      ),
    manager: ({ project, before, limit }) =>
      plainly(
        Effect.map(
          Effect.all([managerReport(env, project), logPage(project, before, limit)]),
          ([report, log]) => ({ ...report, log }),
        ),
      ),
    news: ({ herd, conversation, as, request, keys }, { client }) =>
      plainly(
        Effect.gen(function* () {
          if (herd !== null && !isHerdName(herd)) {
            return yield* new HostRefused({
              reason: `${REFUSED_INPUT}: "${herd}" is not a Herd`,
            });
          }
          const key = herd ?? (yield* askersHerd(client));
          if (key === null) {
            return yield* new HostRefused({
              reason: "invalid_state: no Herd to read News for",
            });
          }
          const trail = yield* newsTrail(env.stateDir, key);
          const batch = yield* once(
            trail,
            {
              operation: "news",
              request,
              ...whoOf(client),
              asked: keys === undefined ? { conversation, as } : { conversation, as, keys },
              result: NewsBatch,
            },
            Effect.gen(function* () {
              const file = yield* newsPath(env.stateDir, key);
              const lines = yield* readNews(file);
              if (keys === undefined) {
                const batch = pendingNews(lines, conversation);
                for (const item of batch.items) {
                  yield* settleNews(file, item.key, as, conversation);
                }
                return batch;
              }
              const batch = pendingNews(lines, conversation, Infinity);
              for (const item of batch.items) {
                if (keys.includes(item.key)) {
                  yield* settleNews(file, item.key, as, conversation);
                }
              }
              return batch;
            }),
          );
          yield* trimAudit(trail, NEWS_TRAIL).pipe(Effect.orDie);
          const items = yield* Effect.forEach(batch.items, (item) =>
            item.escalation !== undefined
              ? Effect.succeed(item)
              : Effect.map(newsOwner(item.run), (project) =>
                  project === null ? item : { ...item, project },
                ),
          );
          return { ...batch, items };
        }),
      ),
    runFindings: ({ runId }) =>
      known(runId).pipe(Effect.andThen(findingsWithStatus(trail(runId))), plainly),
    setFinding: ({ runId, id, status, reason, request }, { client }) =>
      known(runId).pipe(
        Effect.andThen(
          once(
            trail(runId),
            {
              operation: "finding",
              request,
              ...whoOf(client),
              asked: { id, status, reason },
              result: FindingDisposition,
            },
            changingFindings(
              setFinding(
                trail(runId),
                id,
                status,
                reason,
                actorName({ ...whoOf(client), requestId: request }),
              ),
            ),
          ),
        ),
        plainly,
      ),
    dispose: ({ runId, kind, ref, note, request }, { client }) =>
      known(runId).pipe(
        Effect.flatMap(disposedOn(kind, ref)),
        Effect.filterOrFail(
          (kept) =>
            kind !== "superseded" ||
            !Arr.contains(refRuns(kept.ref, env.machine ?? machineName()), kept.run),
          (kept) =>
            new HostRefused({
              reason: `${REFUSED_INPUT}: a superseded line cannot name ${kept.run}, the Run it is recorded on`,
            }),
        ),
        Effect.flatMap((kept) =>
          once(
            trail(runId),
            {
              operation: "disposition",
              request,
              ...whoOf(client),
              asked: { kind, ref, note },
              result: Disposition,
            },
            Effect.gen(function* () {
              const targetView = kind === "superseded" ? yield* known(kept.run) : null;
              const handoff =
                targetView === null
                  ? undefined
                  : ((yield* successorOn(targetView, kept.ref)) ??
                    (yield* localSuccessorOn(targetView, kept.ref)));
              const plain: Disposition = {
                at: yield* nowIso,
                by: actorName({ ...whoOf(client), requestId: request }),
                kind,
                ref: kept.ref,
                note,
              };
              const line: Disposition =
                handoff === undefined ? plain : { ...plain, successor: handoff.successor };
              yield* recordDisposition(trail(handoff?.carrier ?? kept.run), line);
              return line;
            }),
          ),
        ),
        plainly,
      ),
    seen: ({ runId, request }, { client }) =>
      known(runId).pipe(
        Effect.andThen(
          seeing.withPermits(1)(
            once(
              trail(runId),
              {
                operation: "seen",
                request,
                ...whoOf(client),
                asked: {},
                result: Seen,
              },
              Effect.gen(function* () {
                const [first] = yield* readSeen(trail(runId));
                if (first !== undefined) {
                  return first;
                }
                const line = {
                  at: yield* nowIso,
                  by: actorName({ ...whoOf(client), requestId: request }),
                };
                yield* recordSeen(trail(runId), line);
                return line;
              }),
            ),
          ),
        ),
        plainly,
      ),
    focus: ({ runId, agent, request }, { client }) =>
      plainly(
        Effect.gen(function* () {
          yield* known(runId);
          const agents = Arr.filter(
            yield* registeredForRuns([runId]),
            (entry) => agent === undefined || entry.agent === agent,
          ).reverse();
          const sessions = yield* liveHerds(herdr, env);
          return yield* once(
            trail(runId),
            {
              operation: "focus",
              request,
              ...whoOf(client),
              asked: agent === undefined ? {} : { agent },
              result: PaneAt,
            },
            focusPane(sessions, agents).pipe(
              Effect.filterOrFail(
                (at) => at !== null,
                () =>
                  new HostRefused({
                    reason: `${runId} has no live agent on core`,
                  }),
              ),
            ),
          );
        }),
      ),
    steerAbout: ({ runId, text: given, from, dryRun, request }, { client }) => {
      const { text, removed } = scrub(given);
      return Effect.gen(function* () {
        const view = yield* registry.view(runId);
        if (view === null) {
          return {
            ok: false,
            code: "run_not_found",
            human: `No Run "${runId}".`,
            data: {},
          };
        }
        const task = view.task === null ? null : yield* readTask(view.task);
        return yield* once(
          trail(runId),
          {
            operation: "steer",
            request,
            ...whoOf(client),
            asked: { text, from, dryRun },
            result: SteerOutcome,
          },
          Effect.gen(function* () {
            const asker = askerEnv(client);
            const deps = yield* evaluationDeps({
              pluginRoot: asker.pluginRoot,
              herdKey: task?.herd ?? (yield* machineHerd(asker)),
            });
            const said = yield* steer(asker, deps, {
              text,
              target: runId,
              from,
              dryRun,
              requestId: request,
              ...voiceOf(askerOf(client)),
              origin: doorOf(client),
            });
            if (!said.ok) {
              return yield* new SteerUnanswered({
                outcome: {
                  ok: false,
                  code: said.error.code,
                  human: said.error.message,
                  data: fromText(toText(said.error.details)),
                },
              });
            }
            return outcomeSaying(removed, {
              ok: true,
              code: null,
              human: said.human,
              data: fromText(toText(said.data)),
            });
          }),
        );
      }).pipe(
        Effect.catch((cause) =>
          Effect.succeed(
            Schema.is(SteerUnanswered)(cause)
              ? outcomeSaying(removed, cause.outcome)
              : Schema.is(RequestConflict)(cause)
                ? {
                    ok: false,
                    code: "invalid_input",
                    human: cause.reason,
                    data: {},
                  }
                : {
                    ok: false,
                    code: "operation_failed",
                    human: `Collie could not answer: ${reason(cause)}.`,
                    data: {},
                  },
          ),
        ),
        Effect.provideContext(bun),
      );
    },
    followUp: ({ runId, text: given, request, attachments }, { client }) => {
      const { text, removed } = scrub(given);
      return attachedFor(attachments, (asked) =>
        fresh(
          () => runId,
          {
            operation: "followup",
            request,
            ...whoOf(client),
            asked,
            result: Started,
          },
          Effect.gen(function* () {
            const view = yield* known(runId);
            if (!settled(factsOfView(env.stateDir, view))) {
              return yield* new HostRefused({
                reason: "a follow-up is a child of a finished run, and this one is still going",
              });
            }
            const offered = Option.getOrUndefined(
              Arr.findFirst(yield* registry.offers(runId), (one) => one.kind === "follow-up"),
            );
            if (offered === undefined) {
              return yield* new HostRefused({
                reason: `${runId} declares no follow-up, so there is nothing to carry on with`,
              });
            }
            const into =
              offered.textField === undefined
                ? followUpField(offered.arguments)
                : { field: offered.textField };
            if ("refused" in into) {
              return yield* new HostRefused({
                reason: `${runId}'s follow-up "${offered.id}" ${into.refused}`,
              });
            }
            return yield* registry.invoke({
              runId,
              offer: offered.id,
              input: { [into.field]: text },
              request,
              attachments,
            });
          }).pipe(Effect.map(saying(removed))),
        ),
      );
    },
    read: ({ tool, input }, { client }) =>
      Effect.promise(() => import("./tools")).pipe(
        Effect.flatMap(({ answerRead }) =>
          Effect.gen(function* () {
            if (tool !== "collie_run") {
              return yield* answerRead(askerEnv(client), tool, input, undefined, taskRuns);
            }
            const { describeOffers, refusal } = yield* Effect.promise(() => import("./lifecycle"));
            const runs = Effect.map(shared.live, newestFirst);
            const runId = Option.getOrUndefined(
              Schema.decodeUnknownOption(Schema.String)(input.run),
            );
            const related = yield* Effect.cached(
              record !== undefined && runId !== undefined
                ? record
                    .related(runId, [
                      ...record.model.planned(runId),
                      ...descendantsOf(
                        Arr.flatMap([...record.model.indexes().byParent], ([parent, runs]) =>
                          Arr.map([...runs], (child) => ({
                            runId: child,
                            parent,
                          })),
                        ),
                        runId,
                      ),
                    ])
                    .pipe(Effect.map(newestFirst))
                : runId === undefined
                  ? runs
                  : registry
                      .scoped({ _tag: "related", run: runId })
                      .pipe(
                        Effect.map((views) =>
                          newestFirst(Arr.map(views, (view) => factsOfView(env.stateDir, view))),
                        ),
                      ),
            );
            const offers = (id: string) => registry.offers(id).pipe(Effect.provideContext(hosted));
            return yield* answerRead(askerEnv(client), tool, input, {
              runs: record === undefined ? related : runs,
              related,
              offers: (id) =>
                offers(id).pipe(
                  Effect.map((listed) =>
                    listed.length === 0 ? "Nothing is offered." : describeOffers(listed),
                  ),
                  Effect.catch((cause) => Effect.succeed(refusal(cause).error.message)),
                ),
              progress: (id) => progressFor(id).pipe(Effect.provideContext(bun)),
              launches: (id) =>
                readLaunches(id).pipe(
                  Effect.orElseSucceed(() => []),
                  Effect.provideContext(bun),
                ),
              flow: (id) =>
                record !== undefined
                  ? recordFlow(record, id).pipe(
                      Effect.orElseSucceed(() => null),
                      Effect.provideContext(bun),
                    )
                  : Effect.gen(function* () {
                      return yield* taskFlowOf(
                        {
                          env: askerEnv(client),
                          runs: yield* related,
                          alive: yield* shared.aliveNow,
                          offers: (run) => offers(run).pipe(Effect.orElseSucceed(() => [])),
                        },
                        id,
                      );
                    }).pipe(
                      Effect.orElseSucceed(() => null),
                      Effect.provideContext(bun),
                    ),
            });
          }),
        ),
        Effect.provideContext(bun),
      ),
  } satisfies Pick<
    FrontDoorHandlerMap,
    | "workflows"
    | "taskContext"
    | "taskRuns"
    | "taskRunEvidence"
    | "taskChanges"
    | "projectRepositories"
    | "sharedBranches"
    | "projectSuggestions"
    | "projectBacklog"
    | "finishedTasks"
    | "definitions"
    | "changeIntent"
    | "settleDelivery"
    | "manager"
    | "news"
    | "runFindings"
    | "setFinding"
    | "dispose"
    | "seen"
    | "focus"
    | "steerAbout"
    | "followUp"
    | "read"
  >;
};
