import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Result, Schema, flow } from "effect";
import type { Scope } from "effect";
import type { PlatformServices } from "../src/platform";
import type { Records } from "../src/records";
import { readEnv } from "../src/env";
import { resetExecutors } from "../src/executors";
import { connect } from "../src/host";
import { Herdr, RUN_LABEL } from "../src/herdr";
import { carryOutAsked } from "../src/run-actions";
import { readQueue } from "../src/delivery-queue";
import { launchDir } from "../src/launches";
import { everyRegistered, registerAgent, scopeFor } from "../src/registry";
import { appendLine, causalKey } from "../src/steering";
import { nowIso } from "../src/time";
import { recordsAt } from "./support/records";
import { stopHost, until } from "./support/host";
import { proves } from "./support/world";
import type { World } from "./support/world";
import type { FakeHc } from "./support/fake-hc";

const encode = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);
const Sent = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.String,
    params: Schema.optionalKey(Schema.Struct({ terminal: Schema.optionalKey(Schema.String) })),
  }),
);
const decodeSent = Schema.decodeUnknownOption(Sent);

const sendsTo = (core: FakeHc, agent: string, after: number) =>
  Effect.map(
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.readFileString(core.logPath)),
      Effect.orDie,
    ),
    (log) =>
      Arr.filter(
        Arr.drop(Str.split(log, "\n"), after),
        (line) =>
          Option.getOrUndefined(
            Option.map(
              decodeSent(line),
              (call) => call.cmd === "terminal.send" && call.params?.terminal === agent,
            ),
          ) === true,
      ).length,
  );

const logLines = (core: FakeHc) =>
  Effect.map(
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.readFileString(core.logPath)),
      Effect.orDie,
    ),
    (log) => Str.split(log, "\n").length - 1,
  );

const queuedSteer = (
  prefix: string,
  body: (
    world: World,
    core: FakeHc,
  ) => Effect.Effect<void, never, PlatformServices | Records | Scope.Scope>,
) =>
  proves(
    prefix,
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs
          .writeFileString(`${world.home}/outputs.json`, encode([{ verdict: "built" }]))
          .pipe(Effect.orDie);
        yield* fs
          .writeFileString(
            `${world.config}/config.json`,
            encode({ harness: "codex", model: "default", compact_at_tokens: 0, trust: "never" }),
          )
          .pipe(Effect.orDie);
        // WARNING: The host a client spawns inherits this process's environment, so it must own this world's state.
        const set = { COLLIE_STATE_DIR: world.state, COLLIE_USER_DIR: world.config };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const before = Rec.fromEntries(
              Arr.map(Rec.keys(set), (key) => [key, Bun.env[key]] as const),
            );
            Object.assign(Bun.env, set);
            return before;
          }),
          (before) =>
            Effect.sync(() => {
              for (const [key, value] of Rec.toEntries(before)) {
                if (value === undefined) {
                  delete Bun.env[key];
                } else {
                  Bun.env[key] = value;
                }
              }
            }),
        );
        return yield* body(world, core).pipe(
          Effect.provide(recordsAt(world.state)),
          Effect.ensuring(stopHost(world.state)),
        );
      }),
    ["commented-plan.workflow.ts"],
  );

const raced = (world: World, core: FakeHc, as: "sent" | "not-sent") =>
  Effect.gen(function* () {
    resetExecutors();
    const herdr = new Herdr(readEnv({ HC_SOCKET: core.socketPath }));
    const env = readEnv({
      HC_SOCKET: core.socketPath,
      COLLIE_ROOT: world.install,
      COLLIE_STATE_DIR: world.state,
      COLLIE_USER_DIR: world.config,
      HOME: world.home,
      COLLIE_CWD: world.project,
    });
    const client = yield* connect(world.state).pipe(Effect.orDie);
    const { runId } = yield* client
      .start({
        project: world.project,
        id: "commented-plan",
        request: `start-${as}`,
        input: { work: "the picker" },
      })
      .pipe(Effect.orDie);
    yield* until(
      () => client.run({ runId }).pipe(Effect.orDie),
      (one) => one?.status.status === "suspended",
    );
    const original = (yield* herdr.agentList().pipe(Effect.orDie))[0]!;
    yield* core.report(original.name, "working");
    const [done] = yield* carryOutAsked(
      env,
      [{ kind: "deliver", run: runId, agent: original.name, text: "keep the picker", mode: "now" }],
      { origin: "desktop", requestId: `steer-${as}` },
    );
    expect(done?.note).toContain("Queued durably");
    const queued = (yield* readQueue(launchDir(world.state, runId)).pipe(Effect.orDie))[0]!;
    const cause = { kind: "steer" as const, ref: queued.request };
    const delivery = `${runId}-${queued.request}-steer-1`;
    yield* appendLine({
      id: delivery,
      at: yield* nowIso,
      run: runId,
      incarnation: original.terminalId,
      agent: original.name,
      causal_key: causalKey(runId, cause, 0),
      request_id: `${runId}-${queued.request}-steer`,
      cause,
      mode: "boundary",
      text_hash: "lost",
      intent_version: 0,
      attempt: 1,
      state: "unknown",
    });

    const discovering = core.hold("terminal.list");
    yield* herdr.terminalKill(original.terminalId).pipe(Effect.orDie);
    const before = yield* logLines(core);
    const replacement = yield* herdr
      .agentLaunch({
        name: original.name,
        argv: ["sh"],
        cwd: world.project,
        env: {},
        labels: { [RUN_LABEL]: runId },
      })
      .pipe(Effect.orDie);
    const entry = Option.getOrThrow(
      Arr.findLast(yield* everyRegistered, (one) => one.agent === original.name),
    );
    yield* registerAgent(scopeFor(world.project), {
      ...entry,
      paneId: replacement,
      at: yield* nowIso,
      incarnation: { terminalId: replacement, agentSession: null, backend: "core" },
    });
    yield* core.report(original.name, "idle");
    yield* until(
      () => logLines(core),
      (lines) => lines > before + 1,
    );
    yield* client
      .settleDelivery({ runId, delivery, as, request: `reconcile-${as}` })
      .pipe(Effect.orDie);
    discovering();

    const settled = yield* until(
      () => readQueue(launchDir(world.state, runId)).pipe(Effect.orDie),
      (all) => all[0]?.result != null,
    );
    return { result: settled?.[0]?.result, sends: yield* sendsTo(core, original.name, before) };
  });

test("a queued steer reconciled sent while its replacement terminal is looked up is not sent to it", () =>
  queuedSteer("collie-queued-reconciled-sent-", (world, core) =>
    Effect.gen(function* () {
      const { result, sends } = yield* raced(world, core, "sent");
      expect(sends).toBe(0);
      expect(result?.delivered).toBe(true);
    }),
  ));

test("a queued steer reconciled not-sent in the same window is sent to the replacement once", () =>
  queuedSteer("collie-queued-reconciled-not-sent-", (world, core) =>
    Effect.gen(function* () {
      const { result, sends } = yield* raced(world, core, "not-sent");
      expect(sends).toBe(1);
      expect(result?.delivered).toBe(true);
    }),
  ));
