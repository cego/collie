import { answerIntake } from "./review-requests";
import * as Arr from "effect/Array";
import { Clock, Effect, Path, Schema } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { REFUSED_INPUT } from "./engine";
import { SharedDefinition } from "./definitions-model";
import { DefinitionRefused, sharedDefinitions, takeDefinitions } from "./shared-definitions";
import { connectionsOnMachine } from "./connections";
import { recordHostConnectionNews } from "./environment-news";
import { SLACK_BOT_RETIRED } from "./slack-credentials";
import { readConnectionLogin } from "./connection-login";
import { judge, sweepAsked } from "./cleanup";
import type { SweptBy } from "./cleanup";
import { once, recordAudit, trimAudit } from "./audit";
import { usagePhrase } from "./usage-model";
import { buildMachineOwn } from "./views";
import { HostRefused, SharedSettings, ShellResult } from "./board-model";
import { sha256Hex } from "./attachments";
import { voiceOf } from "./proposals";
import { CREATE_SUGGESTED } from "./suggestions";
import { nowIso } from "./time";
import { reason } from "./naming";
import { ownInventory, readOwnWords } from "./own-words";
import { SettingRefused, sharedSettings, takeShared } from "./config";
import { machineName, runShell } from "./peers";
import { fallbacksOf, launchesOf } from "./launches";
import { factsOfView, settled } from "./runs";

import {
  CLEANUP_TRAIL,
  DEFINITIONS_TRAIL,
  SETTINGS_TRAIL,
  USAGE_TRAIL,
} from "./host-handlers-context";
import type { FrontDoorContext, FrontDoorHandlerMap } from "./host-handlers-context";

export const settingsHandlers = (ctx: FrontDoorContext) => {
  const {
    registry,
    layerScope,
    offerShared,
    env,
    bun,
    manualSweepers,
    listed,
    shared,
    failedSuggestions,
    createWaiting,
    usage,
    harnesses,
    schedules,
    recordingUsage,
    recordingShell,
    whoOf,
    plainly,
  } = ctx;
  return {
    refresh: ({ request }, { client }) =>
      once(
        `${env.stateDir}/host`,
        {
          operation: "refresh",
          request,
          ...whoOf(client),
          result: Schema.Boolean,
        },
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const child = yield* spawner.spawn(
            ChildProcess.make("collie", ["--json", "machine", "list"], {
              detached: true,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
              extendEnv: true,
            }),
          );
          yield* Effect.asVoid(child.unref);
          return true;
        }).pipe(
          Effect.uninterruptible,
          Effect.scoped,
          Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        ),
      ).pipe(Effect.provideContext(bun)),
    shell: ({ script, stdin, request }, { client }) =>
      plainly(
        recordingShell
          .withPermits(1)(
            once(
              `${env.stateDir}/shell`,
              {
                operation: "shell",
                request,
                ...whoOf(client),
                asked: {
                  script,
                  stdinHash: stdin === undefined ? null : sha256Hex(stdin),
                },
                result: ShellResult,
              },
              runShell(script, stdin),
            ),
          )
          .pipe(
            Effect.timeoutOrElse({
              duration: "10 minutes",
              orElse: () =>
                Effect.fail(
                  new HostRefused({
                    reason: "the shell did not finish within 10 minutes",
                  }),
                ),
            }),
          ),
      ),
    reviewIntake: ({ claim }) => answerIntake(shared.requested.claimed, claim, machineName()),
    settings: () =>
      sharedSettings(env.userDir).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
      ),
    machineOwn: () =>
      buildMachineOwn(env).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
      ),
    ownInventory: () =>
      ownInventory({ home: env.home, stateDir: env.stateDir }).pipe(Effect.provideContext(bun)),
    ownWords: (_, { client }) =>
      whoOf(client).origin === "desktop"
        ? Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => readOwnWords({ home: env.home, stateDir: env.stateDir }, now)),
            Effect.provideContext(bun),
          )
        : Effect.fail(
            new HostRefused({
              reason:
                "the human's own words are given only to Desktop, on their click there; no chat, agent or command reads them",
            }),
          ),
    setSettings: ({ settings, request }, { client }) =>
      plainly(
        Effect.gen(function* () {
          const who = whoOf(client);
          if (
            who.origin === "agent" &&
            Arr.some(settings, ({ key }) => key === "standing_direction")
          ) {
            return yield* new HostRefused({
              reason:
                "a Run's agent cannot set standing_direction: it reads repositories and trackers, and what it wrote there would reach every chat as the human's words",
            });
          }
          const createAgain = Arr.some(settings, ({ key }) => key === CREATE_SUGGESTED);
          if (createAgain) {
            failedSuggestions.clear();
          }
          const trail = (yield* Path.Path).join(env.stateDir, "settings");
          const taken = yield* once(
            trail,
            {
              operation: "settings",
              request,
              ...who,
              asked: { settings },
              result: SharedSettings,
            },
            takeShared(
              env.userDir,
              settings,
              who.origin === "host"
                ? (who.from?.machine?.name ?? who.origin)
                : who.origin === "desktop"
                  ? (who.from?.client ?? who.origin)
                  : null,
              yield* nowIso,
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new HostRefused({
                    reason:
                      cause instanceof SettingRefused
                        ? `${REFUSED_INPUT}: ${cause.reason}`
                        : reason(cause),
                  }),
              ),
            ),
          );
          yield* trimAudit(trail, SETTINGS_TRAIL).pipe(Effect.orDie);
          yield* offerShared;
          if (createAgain) {
            yield* Effect.forkIn(createWaiting, layerScope);
          }
          return taken;
        }),
      ),
    sharedDefinitions: (_, { client }) =>
      Effect.gen(function* () {
        const held = yield* sharedDefinitions(env.userDir, yield* nowIso);
        const trail = (yield* Path.Path).join(env.stateDir, "definitions");
        yield* recordAudit(trail, {
          operation: "definitions",
          request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
          ...whoOf(client),
          result: Schema.Finite,
          value: held.length,
        }).pipe(Effect.andThen(trimAudit(trail, DEFINITIONS_TRAIL)), Effect.orDie);
        return held;
      }).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.provideContext(bun),
      ),
    setSharedDefinitions: ({ definitions, request }, { client }) =>
      plainly(
        Effect.gen(function* () {
          const who = whoOf(client);
          const trail = (yield* Path.Path).join(env.stateDir, "definitions");
          const held = yield* once(
            trail,
            {
              operation: "share definitions",
              request,
              ...who,
              asked: { definitions },
              result: Schema.Array(SharedDefinition),
            },
            takeDefinitions(
              env.userDir,
              definitions,
              who.from?.machine?.name ?? who.from?.client ?? who.origin,
              yield* nowIso,
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new HostRefused({
                    reason:
                      cause instanceof DefinitionRefused
                        ? `${REFUSED_INPUT}: ${cause.reason}`
                        : reason(cause),
                  }),
              ),
            ),
          );
          yield* trimAudit(trail, DEFINITIONS_TRAIL).pipe(Effect.orDie);
          yield* offerShared;
          return held;
        }),
      ),
    usage: (_, { client }) =>
      plainly(
        Effect.gen(function* () {
          const readings = yield* usage.readings;
          const trail = (yield* Path.Path).join(env.stateDir, "usage");
          const request = yield* (yield* SecureRandom.SecureRandom).uuidV4();
          const value = usagePhrase(readings, yield* Clock.currentTimeMillis).text;
          yield* recordingUsage.withPermits(1)(
            recordAudit(trail, {
              operation: "usage",
              request,
              ...whoOf(client),
              result: Schema.String,
              value,
            }).pipe(Effect.andThen(trimAudit(trail, USAGE_TRAIL)), Effect.orDie),
          );
          return readings;
        }),
      ),
    fallbacks: () =>
      plainly(
        Effect.gen(function* () {
          const unfinished = Arr.filter(
            yield* registry.scoped({ _tag: "live" }),
            (view) => !settled(factsOfView(env.stateDir, view)),
          );
          const launches = yield* launchesOf(Arr.map(unfinished, (view) => view.runId));
          const live = new Set(Arr.map(yield* shared.alive, (agent) => agent.name));
          return fallbacksOf(Arr.flatten([...launches.values()]), live);
        }),
      ),
    models: () => harnesses.catalogues,
    connections: () =>
      connectionsOnMachine(env).pipe(
        Effect.tap((readings) =>
          Effect.forEach(
            readings,
            ({ id, reading }) => recordHostConnectionNews(env, id, reading),
            { discard: true },
          ),
        ),
      ),
    slackChoices: () => Effect.fail(new HostRefused({ reason: SLACK_BOT_RETIRED })),
    connectionLogin: ({ id }) =>
      readConnectionLogin(env, id).pipe(
        Effect.mapError(
          () =>
            new HostRefused({
              reason: `Could not read ${id}'s login; sign in on this Machine`,
            }),
        ),
        Effect.provideContext(bun),
      ),
    cleanup: () => plainly(judge(listed, env.stateDir)),
    schedules: () => schedules.list,
    changeSchedule: ({ change, request }, { client }) =>
      schedules.change(change, request, whoOf(client)),
    sweep: ({ request }, { client }) =>
      plainly(
        Effect.gen(function* () {
          const who = whoOf(client);
          const spoken = { origin: who.origin, request, ...voiceOf(who) };
          const actor: SweptBy = who.from === undefined ? spoken : { ...spoken, from: who.from };
          const trail = (yield* Path.Path).join(env.stateDir, "cleanup");
          const swept = yield* sweepAsked(
            trail,
            { operation: "cleanup", request, ...who, asked: {} },
            manualSweepers,
            env.stateDir,
            actor,
          );
          yield* trimAudit(trail, CLEANUP_TRAIL).pipe(Effect.orDie);
          return swept;
        }),
      ),
  } satisfies Pick<
    FrontDoorHandlerMap,
    | "refresh"
    | "shell"
    | "reviewIntake"
    | "settings"
    | "machineOwn"
    | "ownInventory"
    | "ownWords"
    | "setSettings"
    | "sharedDefinitions"
    | "setSharedDefinitions"
    | "usage"
    | "fallbacks"
    | "models"
    | "connections"
    | "slackChoices"
    | "connectionLogin"
    | "cleanup"
    | "schedules"
    | "changeSchedule"
    | "sweep"
  >;
};
