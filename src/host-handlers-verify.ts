import type { VerifyEvent } from "./verify-model";

import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Deferred, Effect, FileSystem, Option, Queue, Result, Schema, Stream } from "effect";
import { RunRecords } from "./run-records";
import { controlOf, controlSet, untilControlSet } from "./controls";
import { REFUSED_INPUT, runDir, evidenceDir, STOP, AWAITING } from "./engine";
import type { MeasureEvent } from "./measurement-model";
import { verifyAsked } from "./checks";
import { CurrentCheckSlot } from "./check-slot";
import type { CheckSlot } from "./check-slot";
import { waitForMemory } from "./memory-wait";
import { once, recordAudit } from "./audit";
import { HostRefused } from "./board-model";
import { clearOverride } from "./operations";
import { actorName, voiceOf } from "./proposals";
import { nowIso } from "./time";
import { appendLog } from "./oversight";
import { machineName } from "./peers";
import { readLaunches } from "./launches";

import { awaitingEvents, fromText, toText } from "./host-rpcs";
import type { FrontDoorContext, FrontDoorHandlerMap } from "./host-handlers-context";

export const verifyHandlers = (ctx: FrontDoorContext) => {
  const {
    checks,
    hosted,
    reliance,
    env,
    herdr,
    followed,
    whoOf,
    toldVerifyEnded,
    askerEnv,
    trail,
    known,
    plainly,
  } = ctx;
  return {
    verify: (
      { runId, name, executable, argv, cwd, expect, again, isolated, prepare },
      { client },
    ) =>
      Stream.concat(
        Stream.sync(() => ({
          _tag: "Output" as const,
          stream: "stderr" as const,
          text: verifyAsked(name, checks.runningCount(), machineName()),
        })),
        Stream.unwrap(
          Effect.gen(function* () {
            const view = yield* known(runId);
            const { collect, insideRun, missSaid } = yield* Effect.promise(
              () => import("./verify"),
            );
            const { baseTreesDir } = yield* Effect.promise(() => import("./base-tree"));
            const isolation = isolated === true || prepare !== undefined ? { prepare } : undefined;
            const { noteVerification } = yield* Effect.promise(() => import("./metrics"));
            const where = cwd ?? view.cwd;
            if (!(yield* insideRun(where, { cwd: view.cwd, worktree: null }))) {
              return yield* new HostRefused({
                reason: `${REFUSED_INPUT}: "${where}" is not inside run ${runId}; a verification names the tree it ran on.`,
              });
            }
            const check = yield* reliance.relied(runId, {
              executable,
              argv,
              cwd: where,
            });
            if (check !== null) {
              const { record } = check;
              if (record === null) {
                return yield* new HostRefused({
                  reason: `invalid_state: "${check.check}" is one of this Run's Checks and no record answers for it (${missSaid(check.miss)}); Collie's gate runs it itself, on the final tree.`,
                });
              }
              const log = record.log === undefined ? "" : `; its log is ${record.log}`;
              return Stream.make(
                {
                  _tag: "Output" as const,
                  stream: "stderr" as const,
                  text: `not run again: verification ${record.id} of "${check.check}" ${record.result === "pass" ? "passed" : "failed"} on this tree${log}\n`,
                },
                {
                  _tag: "Result" as const,
                  verification: record,
                  ran: false,
                },
              );
            }
            const found =
              again === true
                ? null
                : yield* reliance.recorded(runId, {
                    name,
                    executable,
                    argv,
                    cwd: where,
                    expect,
                    ...(isolation !== undefined && { isolated: isolation }),
                  });
            const recorded = found?.record ?? null;
            if (recorded !== null) {
              const log = recorded.log === undefined ? "" : `; its log is ${recorded.log}`;
              return Stream.make(
                {
                  _tag: "Output" as const,
                  stream: "stderr" as const,
                  text: `not run again: verification ${recorded.id} of "${name}" ${recorded.result === "pass" ? "passed" : "failed"} on this tree${log}; --again runs it anyway\n`,
                },
                {
                  _tag: "Result" as const,
                  verification: recorded,
                  ran: false,
                },
              );
            }
            return Stream.callback<typeof VerifyEvent.Type, HostRefused>(
              (queue) =>
                Effect.gen(function* () {
                  const echo = (stream: "stdout" | "stderr") => (text: string) =>
                    Queue.offer(queue, {
                      _tag: "Output",
                      stream,
                      text,
                    }).pipe(Effect.asVoid);
                  if (found?.miss) {
                    yield* echo("stderr")(`running it: ${missSaid(found.miss)}\n`);
                  }
                  const from = whoOf(client).from;
                  const step =
                    from?.run === runId
                      ? Option.getOrUndefined(
                          Arr.findLast(
                            yield* readLaunches(runId),
                            (one) => one.agent === from.agent,
                          ),
                        )?.step
                      : undefined;
                  const fs = yield* FileSystem.FileSystem;
                  const runRecords = yield* RunRecords;
                  const stopped = controlSet(runId, STOP).pipe(
                    Effect.provideService(RunRecords, runRecords),
                  );
                  const untilStopped = untilControlSet(runId, STOP).pipe(
                    Effect.provideService(RunRecords, runRecords),
                  );
                  // WARNING: the slot needs a scope of its own: the stream's outlives the verify, so it would never be freed.
                  const collected = yield* Effect.scoped(
                    Effect.gen(function* () {
                      const slot: CheckSlot = {
                        recorded: null,
                        admit: null,
                      };
                      const memory = yield* waitForMemory({
                        env,
                        stateDir: env.stateDir,
                        runId,
                        what: `collie verify "${name}"`,
                        checkout: where,
                        reserve: "disk-intensive",
                        asker:
                          whoOf(client).origin === "agent" && from?.run === runId
                            ? (from.agent ?? null)
                            : null,
                        stopped,
                        untilStopped,
                        say: (sentence) => echo("stderr")(`${sentence}\n`),
                        checkSlot: { scope: yield* Effect.scope, slot },
                      });
                      if (memory === "stopped") {
                        return "stopped" as const;
                      }
                      const started = pipe(yield* nowIso, Str.replaceAll(/[:.]/g, "-"));
                      const log = `${evidenceDir(env.stateDir, runId)}/verify/${started}-${pipe(name, Str.replaceAll(/[^\w.-]/g, "_"))}.log`;
                      return yield* Effect.raceFirst(
                        collect(
                          evidenceDir(env.stateDir, runId),
                          {
                            run: runId,
                            name,
                            executable,
                            argv,
                            cwd: where,
                            by: "agent",
                            expect,
                            log,
                            step: step?.step,
                            place: step?.place,
                            ...(isolation !== undefined && {
                              isolated: {
                                ...isolation,
                                checkouts: baseTreesDir(env.stateDir, runId),
                              },
                            }),
                          },
                          {
                            stdout: echo("stdout"),
                            stderr: echo("stderr"),
                            started: (check) =>
                              Queue.offer(queue, {
                                _tag: "Started",
                                check,
                              }).pipe(Effect.asVoid),
                            said: (line) =>
                              echo("stderr")(`${line}\n`).pipe(
                                Effect.andThen(appendLog(runDir(env.stateDir, runId), line)),
                                Effect.ignore({ log: "Warn" }),
                                Effect.provideService(RunRecords, runRecords),
                                Effect.provideService(FileSystem.FileSystem, fs),
                              ),
                          },
                        ).pipe(
                          Effect.mapError(
                            (cause) =>
                              new HostRefused({
                                reason: `${cause.state ? "invalid_state" : REFUSED_INPUT}: ${cause.why}`,
                              }),
                          ),
                          Effect.result,
                          Effect.provideService(CurrentCheckSlot, slot),
                        ),
                        // WARNING: Ending the race ends the command's process group with its scope.
                        untilStopped.pipe(
                          Effect.as(
                            Result.fail(
                              new HostRefused({
                                reason: `invalid_state: run ${runId} was stopped while "${name}" ran, so it was ended and recorded nothing.`,
                              }),
                            ),
                          ),
                        ),
                      );
                    }),
                  );
                  if (collected === "stopped") {
                    yield* Queue.fail(
                      queue,
                      new HostRefused({
                        reason: `invalid_state: run ${runId} was stopped while "${name}" waited to start, so it did not run.`,
                      }),
                    );
                    return;
                  }
                  if (collected._tag === "Failure") {
                    yield* Queue.fail(queue, collected.failure);
                    return;
                  }
                  yield* noteVerification(evidenceDir(env.stateDir, runId), collected.success);
                  yield* recordAudit(trail(runId), {
                    operation: "verify",
                    request: collected.success.id,
                    ...whoOf(client),
                    asked: { name, executable, argv, cwd: where, expect },
                    result: Schema.Json,
                    value: fromText(toText(collected.success)),
                  }).pipe(Effect.orDie);
                  yield* Queue.offer(queue, {
                    _tag: "Result",
                    verification: collected.success,
                    ran: true,
                  });
                  yield* toldVerifyEnded(client, collected.success);
                  yield* Queue.end(queue);
                }).pipe(Effect.provideContext(hosted)),
              { bufferSize: 16 },
            );
          }),
        ),
      ),
    verifyFollow: ({ check }) => {
      const done = followed.get(check);
      return done === undefined
        ? Stream.fail(
            new HostRefused({
              reason: `invalid_state: check ${check} is not one this host took over.`,
            }),
          )
        : awaitingEvents(
            Stream.fromEffect(
              Effect.map(Deferred.await(done), (verification) => ({
                _tag: "Result" as const,
                verification,
                ran: true,
              })),
            ),
          );
    },
    measure: ({ runId, base, cwd, plan, pass, reason }, { client }) =>
      awaitingEvents(
        Stream.unwrap(
          Effect.gen(function* () {
            const view = yield* known(runId);
            const { insideRun } = yield* Effect.promise(() => import("./verify"));
            const { measure } = yield* Effect.promise(() => import("./measurement"));
            const where = cwd ?? view.cwd;
            if (!(yield* insideRun(where, { cwd: view.cwd, worktree: null }))) {
              return yield* new HostRefused({
                reason: `${REFUSED_INPUT}: "${where}" is not inside run ${runId}; a Measurement's candidate is the Run's own tree.`,
              });
            }
            return Stream.callback<typeof MeasureEvent.Type, HostRefused>(
              (queue) =>
                Effect.gen(function* () {
                  const runRecords = yield* RunRecords;
                  const answered = yield* measure({
                    stateDir: env.stateDir,
                    env,
                    ask: {
                      runId,
                      base,
                      cwd: where,
                      plan,
                      pass,
                      ...(reason !== undefined && { reason }),
                    },
                    evidence: evidenceDir(env.stateDir, runId),
                    awaiting: controlOf(runRecords, AWAITING, runId),
                    stopped: controlSet(runId, STOP).pipe(
                      Effect.provideService(RunRecords, runRecords),
                    ),
                    untilStopped: untilControlSet(runId, STOP).pipe(
                      Effect.provideService(RunRecords, runRecords),
                    ),
                    say: (text) => Queue.offer(queue, { _tag: "Said", text }).pipe(Effect.asVoid),
                  }).pipe(
                    Effect.mapError(
                      (cause) =>
                        new HostRefused({
                          reason: `${REFUSED_INPUT}: ${cause.why}`,
                        }),
                    ),
                    Effect.result,
                  );
                  if (answered._tag === "Failure") {
                    return yield* Queue.fail(queue, answered.failure);
                  }
                  if (answered.success === "stopped") {
                    return yield* Queue.fail(
                      queue,
                      new HostRefused({
                        reason: `invalid_state: run ${runId} was stopped before its Measurement finished, so none was recorded.`,
                      }),
                    );
                  }
                  const { measurement, ran } = answered.success;
                  if (ran) {
                    yield* recordAudit(trail(runId), {
                      operation: "measure",
                      request: measurement.id,
                      ...whoOf(client),
                      asked: {
                        base,
                        cwd: where,
                        plan,
                        pass,
                        ...(reason !== undefined && { reason }),
                      },
                      result: Schema.Json,
                      value: {
                        measurement: measurement.id,
                        result: measurement.result._tag,
                      },
                    }).pipe(Effect.orDie);
                  }
                  yield* Queue.offer(queue, {
                    _tag: "Result",
                    measurement,
                    ran,
                  });
                  yield* Queue.end(queue);
                }).pipe(Effect.provideContext(hosted)),
              { bufferSize: 16 },
            );
          }),
        ),
      ),
    rememberVerification: ({ runId, replace, request }, { client }) =>
      plainly(
        once(
          trail(runId),
          {
            operation: "remember-verification",
            request,
            ...whoOf(client),
            asked: { runId, replace },
            result: Schema.Json,
          },
          Effect.gen(function* () {
            const view = yield* known(runId);
            const { rememberChecks } = yield* Effect.promise(() => import("./lifecycle"));
            return fromText(
              toText(
                yield* rememberChecks(askerEnv(client), {
                  runId,
                  replace,
                  checkouts: [view.cwd, view.project],
                }),
              ),
            );
          }),
        ),
      ),
    clearOverride: ({ runId, agent, request }, { client }) =>
      plainly(
        once(
          trail(runId),
          {
            operation: "clear-override",
            request,
            ...whoOf(client),
            asked: { runId, agent },
            result: Schema.Json,
          },
          known(runId).pipe(
            Effect.andThen(
              clearOverride(
                env.stateDir,
                herdr,
                runId,
                agent,
                actorName({ ...whoOf(client), requestId: request }),
                voiceOf(whoOf(client)),
              ),
            ),
            Effect.map((value) => fromText(toText(value))),
          ),
        ),
      ),
  } satisfies Pick<
    FrontDoorHandlerMap,
    "verify" | "verifyFollow" | "measure" | "rememberVerification" | "clearOverride"
  >;
};
