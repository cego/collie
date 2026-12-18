import * as Arr from "effect/Array";
import { Effect, Fiber, FileSystem, Layer, Option, Queue, Scope, Stream } from "effect";
import type { PluginEnv } from "./env";
import { Registry, owesReport } from "./engine";
import type { CrashPoint, RunView } from "./engine";
import { Store } from "./store";
import type { RunReport } from "./board-model";
import { Agents } from "./agents";
import { readLaunches } from "./launches";
import { asks, asksRun, isSettled } from "./lifecycle";
import { machineName, peersOf } from "./peers";
import { currentPid, signalProcess } from "./lock";
import { socketOf } from "./host";
import { nowIso } from "./time";
import { isJsonObject, isString } from "./schema";
import type { Asker } from "./proposals";
import { notifyRunLink, owedRunLinks, resendRunLink } from "./run-link-delivery";
import type { Peer } from "./peers-model";
import { Artefacts } from "./artefacts";
import { factsOfView } from "./runs";
import { nextLinked } from "./syncers/peers";
import { closeAgainAfter } from "./syncers/reports";
import { catchNonInterrupt } from "./syncers/rounds";
import { logsOwed, newsOwed, offerLogsOwed, offerOwed } from "./manager-forward";

export const reportsLayer = (opts: {
  env: PluginEnv;
  installation: string;
  stamp: string;
  crashAt?: CrashPoint;
  linked: Queue.Dequeue<Peer>;
  live: (installation: string) => Effect.Effect<boolean>;
  moved: Stream.Stream<void>;
  coreMoved: Stream.Stream<void>;
  closeAgain?: (failures: number) => Effect.Effect<void>;
}) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* Registry;
      const store = yield* Store;
      const agents = yield* Agents;
      const fs = yield* FileSystem.FileSystem;
      const env = { ...opts.env, hostStamp: opts.stamp, pairs: false };
      const ownMachine = { installation: opts.installation, name: machineName() };
      const write = store.reported;
      const failedClosures = new Set<string>();
      const closeFailures = new Map<string, number>();
      const closeTimers = new Map<string, Fiber.Fiber<unknown>>();
      const dropTimer = (run: string) =>
        Effect.suspend(() => {
          const timer = closeTimers.get(run);
          closeTimers.delete(run);
          return timer === undefined ? Effect.void : Fiber.interrupt(timer);
        });
      const retried = yield* Queue.unbounded<void>();
      const scope = yield* Scope.Scope;

      const close = (view: RunView) =>
        Effect.gen(function* () {
          const stopped = yield* agents.halt(view.runId);
          if (stopped.left.length > 0) {
            return { done: false, note: Arr.join(stopped.left, "; ") };
          }
          return { done: true, note: "The Run's agents are closed." };
        });

      const tell = (view: RunView) =>
        Effect.gen(function* () {
          const who = view.requestedBy;
          const at = yield* nowIso;
          const undelivered: (note: string, unreached?: boolean) => RunReport = (
            note: string,
            unreached = false,
          ) => ({
            state: "undelivered",
            at,
            note,
            unreached,
            closed: false,
          });
          if (who === undefined) {
            return undelivered("No agent requested this Run.");
          }
          const peer =
            who.machine.installation === opts.installation
              ? null
              : Option.getOrUndefined(
                  Arr.findFirst(
                    yield* peersOf(env.stateDir),
                    (one) => one.installation === who.machine.installation,
                  ),
                );
          if (peer === undefined) {
            return undelivered(`The requesting Machine ${who.machine.name} is no longer paired.`);
          }
          const launches = yield* readLaunches(view.runId);
          const agent = launches.at(-1)?.agent;
          const actor: Asker = {
            origin: agent === undefined ? "host" : "agent",
            from: { run: view.runId, agent: agent ?? "host", machine: ownMachine },
          };
          const status = view.status;
          const summary =
            status.status === "failed"
              ? status.reason
              : status.status === "complete" &&
                  isJsonObject(status.value) &&
                  isString(status.value.summary)
                ? status.value.summary
                : "The Run settled; read its full Output.";
          const text = `${view.runId}: ${status.status}.\n${summary}\nFull Output: collie run show ${view.runId}`;
          const reached = peer === null ? env : { ...env, machine: peer.name };
          const sent = yield* asksRun(
            reached,
            who.run,
            (client) =>
              client.steer({
                runId: who.run,
                agent: who.agent,
                text,
                request: `report-${view.runId}`,
                mode: "boundary",
              }),
            actor,
          ).pipe(Effect.timeoutOption("15 seconds"));
          if (Option.isNone(sent)) {
            return undelivered("Delivery was not confirmed within 15 seconds.", true);
          }
          const answer = sent.value;
          if (!answer.ok) {
            return undelivered(answer.error.message, answer.unreached === true);
          }
          if (!answer.value.delivered) {
            return undelivered(answer.value.detail || "The requesting agent is gone.");
          }
          if (opts.crashAt === "reported") {
            yield* signalProcess(yield* currentPid, "SIGKILL");
          }
          return {
            state: "delivered" as const,
            at,
            note: `Delivered to ${who.agent} of ${who.run} on ${who.machine.name}.`,
            closed: false,
          };
        });

      const finish = (view: RunView) =>
        Effect.gen(function* () {
          let report = view.report;
          if (report === undefined) {
            const catalogue = yield* Artefacts;
            yield* catalogue.prepareReports(factsOfView(env.stateDir, view));
            const reading = { ...view, narratives: yield* catalogue.reports(view.runId) };
            yield* notifyRunLink(env, opts.installation, reading, "settled");
            report = yield* tell(reading);
            yield* write(view.runId, report);
          }
          if (view.closes === "reported" && !report.closed) {
            const closed = yield* close(view);
            yield* dropTimer(view.runId);
            if (closed.done) {
              closeFailures.delete(view.runId);
            } else {
              failedClosures.add(view.runId);
              const failures = (closeFailures.get(view.runId) ?? 0) + 1;
              closeFailures.set(view.runId, failures);
              const timer = yield* Effect.forkIn(
                (opts.closeAgain ?? closeAgainAfter)(failures).pipe(
                  Effect.andThen(Effect.sync(() => failedClosures.delete(view.runId))),
                  Effect.andThen(Queue.offer(retried, undefined)),
                ),
                scope,
              );
              closeTimers.set(view.runId, timer);
            }
            yield* write(view.runId, { ...report, closed: closed.done, closure: closed.note });
          }
        });

      const sweep = Effect.gen(function* () {
        if (!(yield* fs.exists(socketOf(env.stateDir)))) {
          return;
        }
        const views = yield* Effect.forEach(
          Arr.filter(
            yield* store.reportsPending,
            (row) => owesReport(row) && !failedClosures.has(row.run),
          ),
          (row) => registry.view(row.run),
          { concurrency: 4 },
        );
        yield* Effect.forEach(
          Arr.filter(
            views,
            (view): view is RunView =>
              view !== null &&
              isSettled(view) &&
              (view.report === undefined || (view.closes === "reported" && !view.report.closed)),
          ),
          finish,
          { concurrency: 4, discard: true },
        );
      });
      yield* Effect.forkScoped(
        Stream.runForEach(
          Stream.merge(
            Stream.as(
              Stream.concat(
                Stream.succeed(undefined),
                Stream.merge(opts.moved, Stream.fromQueue(retried)),
              ),
              false,
            ),
            Stream.as(opts.coreMoved, true),
          ),
          (coreMoved) =>
            Effect.suspend(() => {
              if (coreMoved) {
                failedClosures.clear();
              }
              return sweep;
            }).pipe(
              catchNonInterrupt((cause) => Effect.logWarning("a reports sweep failed", cause)),
            ),
        ),
      );

      const retell = (view: RunView, prior: RunReport) =>
        Effect.gen(function* () {
          const { state, at, note, tries = [], closed, closure } = prior;
          const report = { ...(yield* tell(view)), tries: [...tries, { state, at, note }], closed };
          yield* write(view.runId, closure === undefined ? report : { ...report, closure });
        });

      // WARNING: a peer's link is up before its host serves calls over it.
      const answers = (peer: Peer) =>
        asks({ ...env, machine: peer.name }, (client) => client.identity()).pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.map((answered) => Option.isSome(answered) && answered.value.ok),
        );

      const resend = (peer: Peer) =>
        Effect.gen(function* () {
          const views = yield* Effect.forEach(
            Arr.filter(yield* store.runs, owesReport),
            (row) => registry.view(row.run),
            { concurrency: 4 },
          );
          const owed = [];
          for (const view of views) {
            if (view?.requestedBy?.machine.installation !== peer.installation) {
              continue;
            }
            const notices = yield* owedRunLinks(env, view, peer);
            const report = view.report;
            const untold =
              isSettled(view) &&
              (report === undefined ||
                (report.state === "undelivered" && report.unreached === true));
            if (notices.length > 0 || untold) {
              owed.push({ view, notices });
            }
          }
          const news = yield* newsOwed(env.stateDir, peer.installation);
          const logs = yield* logsOwed(env.stateDir, peer.installation);
          if (owed.length === 0 && news === 0 && logs === 0) {
            yield* Effect.logInfo(`${peer.name} is linked: nothing is owed to it`);
            return true;
          }
          if (!(yield* answers(peer))) {
            return false;
          }
          let sent = 0;
          for (const { view, notices } of owed) {
            for (const notice of notices) {
              yield* resendRunLink(env, view, peer, notice);
            }
            sent += notices.length;
            const report = view.report;
            if (
              report?.state === "undelivered" &&
              report.unreached === true &&
              (view.closes !== "reported" || report.closed)
            ) {
              yield* retell(view, report);
              sent += 1;
            }
          }
          sent += news - (yield* offerOwed(env, peer.installation, opts.installation));
          sent += logs - (yield* offerLogsOwed(env, peer.installation, opts.installation));
          yield* Effect.logInfo(
            `${peer.name} is linked: ${sent} notices, reports and News items sent again`,
          );
          return false;
        });

      const due = new Map<string, Peer>();
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const linked = yield* nextLinked(opts.linked, due.size > 0);
          if (Option.isSome(linked)) {
            due.set(linked.value.installation, linked.value);
          }
          for (const [installation, peer] of due) {
            if (!(yield* opts.live(installation)) || (yield* resend(peer))) {
              due.delete(installation);
            }
          }
        }).pipe(Effect.forever),
      );
    }),
  );
