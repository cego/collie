import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem, Schema } from "effect";
import { Agents } from "../src/agents";
import { Herdr, RUN_LABEL } from "../src/herdr";
import { readQueue } from "../src/delivery-queue";
import { launchDir } from "../src/launches";
import { everyRegistered, registerAgent, scopeFor } from "../src/registry";
import { appendLine, causalKey, deliveriesOf } from "../src/steering";
import { nowIso } from "../src/time";
import { Rig } from "./support/recorder";
import { runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures } from "./support/host";
import { ROOT, until, watching } from "./support/watching";
import type { ForgeModel } from "./support/forge";

class Discovering extends Herdr {
  private armed = false;
  readonly reached = Deferred.makeUnsafe<void>();
  readonly go = Deferred.makeUnsafe<void>();
  arm() {
    this.armed = true;
  }
  override agentList() {
    return Effect.suspend(() => {
      if (!this.armed) {
        return super.agentList();
      }
      this.armed = false;
      return Deferred.succeed(this.reached, undefined).pipe(
        Effect.andThen(Deferred.await(this.go)),
        Effect.andThen(super.agentList()),
      );
    });
  }
}

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };

const Sent = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.String,
    params: Schema.optionalKey(Schema.Struct({ terminal: Schema.optionalKey(Schema.String) })),
  }),
);
const decodeSent = Schema.decodeUnknownOption(Sent);

let rig: Rig;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runLive(rig.close()));

const logLines = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return Str.split(yield* fs.readFileString((yield* rig.startCore()).logPath), "\n");
}).pipe(Effect.orDie);

const sendsTo = (agent: string, after: number) =>
  Effect.map(
    logLines,
    (lines) =>
      Arr.filter(Arr.drop(lines, after), (line) =>
        Option.exists(
          decodeSent(line),
          (call) => call.cmd === "terminal.send" && call.params?.terminal === agent,
        ),
      ).length,
  );

const tendQueue = Effect.flatMap(Agents, (agents) =>
  agents.tendQuestions(
    () => ({ ask: () => Effect.void, asked: Effect.succeed([]), close: () => Effect.void }),
    () => Effect.succeed(new Map()),
  ),
);

// WARNING: the original delivery is seeded `unknown` because the stand-in core cannot leave a send unanswered.
const scene = (host: ReturnType<typeof watching>, request: string) =>
  Effect.gen(function* () {
    const core = yield* rig.startCore();
    const herdr = new Herdr(rig.pluginEnv({ COLLIE_ROOT: ROOT }));
    const door = yield* host.door;
    const { runId } = yield* host.started(
      `${fixtures}/commented-plan.workflow.ts`,
      `start-${request}`,
      {
        work: "the picker",
      },
    );
    yield* until(
      () => host.status(runId),
      (view) => view?.status.status === "suspended",
    );
    const original = (yield* herdr.agentList().pipe(Effect.orDie))[0]!;
    const cause = { kind: "steer" as const, ref: request };
    const delivery = `${runId}-${request}-steer-1`;
    const lost = Effect.gen(function* () {
      yield* appendLine({
        id: delivery,
        at: yield* nowIso,
        run: runId,
        incarnation: original.terminalId,
        agent: original.name,
        causal_key: causalKey(runId, cause, 0),
        request_id: `${runId}-${request}-steer`,
        cause,
        mode: "boundary",
        text_hash: "lost",
        intent_version: 0,
        attempt: 1,
        state: "unknown",
      });
    });
    const replaced = Effect.gen(function* () {
      yield* herdr.terminalKill(original.terminalId).pipe(Effect.orDie);
      const before = (yield* logLines).length;
      const replacement = yield* herdr
        .agentLaunch({
          name: original.name,
          argv: ["sh"],
          cwd: rig.projectDir,
          env: {},
          labels: { [RUN_LABEL]: runId },
        })
        .pipe(Effect.orDie);
      const entry = Option.getOrThrow(
        Arr.findLast(yield* everyRegistered, (one) => one.agent === original.name),
      );
      yield* registerAgent(scopeFor(rig.projectDir), {
        ...entry,
        paneId: replacement,
        at: yield* nowIso,
        incarnation: { terminalId: replacement, agentSession: null, backend: "core" },
      });
      yield* core.report(original.name, "idle");
      return { before, replacement };
    });
    const settle = (as: "sent" | "not-sent") =>
      door
        .settleDelivery({ runId, delivery, as, request: `reconcile-${request}` })
        .pipe(Effect.orDie);
    const onReplacement = (replacement: string, id: string | undefined) =>
      Effect.map(deliveriesOf(runId), (all) =>
        Arr.filter(all, (one) => one.incarnation === replacement && one.id === id),
      );
    return { core, runId, original, delivery, lost, replaced, settle, onReplacement };
  });

const queuedRace = (as: "sent" | "not-sent") => {
  const discovering = new Discovering(rig.pluginEnv({ COLLIE_ROOT: ROOT }));
  const host = watching(rig, undefined, {
    herdr: discovering,
    harness: "codex",
    model: "default",
  });
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* rig.queueOutputs([{ verdict: "built" }]);
      return yield* host.session(
        forge,
        Effect.gen(function* () {
          const request = `queued-${as}`;
          const at = yield* scene(host, request);
          yield* at.core.report(at.original.name, "working");
          const asked = yield* (yield* Agents).steer({
            runId: at.runId,
            request,
            agent: at.original.name,
            text: "keep the picker",
            mode: "now",
          });
          expect(asked).toMatchObject({ queued: true });
          yield* at.lost;
          const { before, replacement } = yield* at.replaced;

          discovering.arm();
          const draining = yield* Effect.forkChild(tendQueue);
          yield* Deferred.await(discovering.reached);
          yield* at.settle(as);
          yield* Deferred.succeed(discovering.go, undefined);
          yield* Fiber.join(draining);
          yield* tendQueue;

          const result = (yield* readQueue(launchDir(host.dir(), at.runId)).pipe(Effect.orDie))[0]
            ?.result;
          return {
            sends: yield* sendsTo(at.original.name, before),
            result,
            delivery: at.delivery,
            onReplacement: yield* at.onReplacement(replacement, result?.delivery),
          };
        }),
      );
    }),
  );
};

test("a queued steer reconciled sent while its replacement terminal is looked up is settled with the original receipt and not sent", () =>
  queuedRace("sent").then(({ sends, result, delivery, onReplacement }) => {
    expect(sends).toBe(0);
    expect(result).toMatchObject({ delivered: true, delivery, observed: false });
    expect(onReplacement).toEqual([]);
  }));

test("a queued steer reconciled not-sent in the same window is sent to the replacement once, with its receipt", () =>
  queuedRace("not-sent").then(({ sends, result, onReplacement }) => {
    expect(sends).toBe(1);
    expect(result).toMatchObject({ delivered: true, observed: true });
    expect(Arr.map(onReplacement, (one) => one.state)).toEqual(["acknowledged"]);
  }));

test("a steer asked again after its delivery was reconciled sent is not sent to the agent's replacement terminal", () => {
  const host = watching(rig);
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* rig.queueOutputs([{ verdict: "built" }]);
      const { sends, told, delivery, onReplacement } = yield* host.session(
        forge,
        Effect.gen(function* () {
          const request = "direct";
          const at = yield* scene(host, request);
          yield* at.lost;
          yield* at.settle("sent");
          const { before, replacement } = yield* at.replaced;
          const told = yield* (yield* Agents).steer({
            runId: at.runId,
            request,
            agent: at.original.name,
            text: "keep the picker",
            mode: "now",
          });
          return {
            sends: yield* sendsTo(at.original.name, before),
            told,
            delivery: at.delivery,
            onReplacement: yield* at.onReplacement(replacement, at.delivery),
          };
        }),
      );
      expect(sends).toBe(0);
      expect(told).toMatchObject({ delivered: true, delivery, observed: false });
      expect(onReplacement).toEqual([]);
    }),
  );
});
