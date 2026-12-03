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
import { FakeBin } from "./support/bin";
import { fixtures } from "./support/host";
import { ROOT, until, watching } from "./support/watching";
import type { ForgeModel } from "./support/forge";

class Discovering extends Herdr {
  private armed = false;
  private unobserved = false;
  unobserveNext() {
    this.unobserved = true;
  }
  override agentPrompt(target: string, text: string) {
    return Effect.suspend(() => {
      if (!this.unobserved) {
        return super.agentPrompt(target, text);
      }
      this.unobserved = false;
      return Effect.succeed("unobserved" as const);
    });
  }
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

const NO_FORGE: ForgeModel = {
  installed: true,
  loggedIn: [],
  login: "mk",
  mrs: [],
};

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

const tendQueue = (live: ReadonlyArray<string>) =>
  Effect.flatMap(Agents, (agents) =>
    agents.tendQuestions(
      live,
      () => ({
        ask: () => Effect.void,
        asked: Effect.succeed([]),
        close: () => Effect.void,
      }),
      () => Effect.succeed(new Map()),
    ),
  );

const noCodex = Effect.gen(function* () {
  const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/codex-bin`), (made) =>
    made.restore(),
  );
  yield* bin.add("codex", "exit 1");
});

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
    const seed = (state: "unknown" | "acknowledged", incarnation = original.terminalId) =>
      Effect.gen(function* () {
        yield* appendLine({
          id: delivery,
          at: yield* nowIso,
          run: runId,
          incarnation,
          agent: original.name,
          causal_key: causalKey(runId, cause, 0),
          request_id: `${runId}-${request}-steer`,
          cause,
          mode: "boundary",
          text_hash: "lost",
          intent_version: 0,
          attempt: 1,
          state,
        });
      });
    const lost = seed("unknown");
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
        incarnation: {
          terminalId: replacement,
          agentSession: null,
          backend: "core",
        },
      });
      yield* core.report(original.name, "idle");
      return { before, replacement };
    });
    const settle = (as: "sent" | "not-sent") =>
      door
        .settleDelivery({
          runId,
          delivery,
          as,
          request: `reconcile-${request}`,
        })
        .pipe(Effect.orDie);
    const onReplacement = (replacement: string, id: string | undefined) =>
      Effect.map(deliveriesOf(runId), (all) =>
        Arr.filter(all, (one) => one.incarnation === replacement && one.id === id),
      );
    return {
      core,
      runId,
      original,
      delivery,
      seed,
      lost,
      replaced,
      settle,
      onReplacement,
    };
  });

const queuedRace = (as: "sent" | "not-sent", busy = false) => {
  const discovering = new Discovering(rig.pluginEnv({ COLLIE_ROOT: ROOT }));
  const host = watching(rig, undefined, {
    herdr: discovering,
    harness: "codex",
    model: "default",
  });
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* noCodex;
      yield* rig.queueOutputs([{ verdict: "built" }]);
      return yield* host.session(
        forge,
        Effect.gen(function* () {
          const request = `queued-${as}${busy ? "-busy" : ""}`;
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
          const draining = yield* Effect.forkChild(tendQueue([at.runId]));
          yield* Deferred.await(discovering.reached);
          yield* at.settle(as);
          if (busy) {
            yield* at.core.report(at.original.name, "working");
          }
          yield* Deferred.succeed(discovering.go, undefined);
          yield* Fiber.join(draining);
          const first = yield* readQueue(launchDir(host.dir(), at.runId)).pipe(Effect.orDie);
          yield* tendQueue([at.runId]);

          const result = (yield* readQueue(launchDir(host.dir(), at.runId)).pipe(Effect.orDie))[0]
            ?.result;
          return {
            sends: yield* sendsTo(at.original.name, before),
            settledFirst: first[0]?.result ?? null,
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
    expect(result).toMatchObject({
      delivered: true,
      delivery,
      observed: false,
    });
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
      yield* noCodex;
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
      expect(told).toMatchObject({
        delivered: true,
        delivery,
        observed: false,
      });
      expect(onReplacement).toEqual([]);
    }),
  );
});

test("a queued steer reconciled sent while discovery runs is settled with its receipt in that pass even when the replacement is busy", () =>
  queuedRace("sent", true).then(({ sends, settledFirst, delivery }) => {
    expect(sends).toBe(0);
    expect(settledFirst).toMatchObject({
      delivered: true,
      delivery,
      observed: false,
    });
  }));

const codexHost = () => watching(rig, undefined, { harness: "codex", model: "default" });

test("a queued steer whose original delivery is unknown stays pending, and is sent once after it is reconciled not-sent", () => {
  const host = codexHost();
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* noCodex;
      yield* rig.queueOutputs([{ verdict: "built" }]);
      const { sends, waiting, result } = yield* host.session(
        forge,
        Effect.gen(function* () {
          const request = "pending-unknown";
          const at = yield* scene(host, request);
          yield* at.core.report(at.original.name, "working");
          yield* (yield* Agents).steer({
            runId: at.runId,
            request,
            agent: at.original.name,
            text: "keep the picker",
            mode: "now",
          });
          yield* at.lost;
          const { before } = yield* at.replaced;
          const queue = readQueue(launchDir(host.dir(), at.runId)).pipe(Effect.orDie);
          yield* tendQueue([at.runId]);
          const waiting = (yield* queue)[0]?.result ?? null;
          yield* at.settle("not-sent");
          yield* tendQueue([at.runId]);
          yield* tendQueue([at.runId]);
          return {
            sends: yield* sendsTo(at.original.name, before),
            waiting,
            result: (yield* queue)[0]?.result,
          };
        }),
      );
      expect(waiting).toBeNull();
      expect(sends).toBe(1);
      expect(result).toMatchObject({ delivered: true, observed: true });
    }),
  );
});

test("a queued steer is left while its Run is not Live, and sent once it is", () => {
  const host = codexHost();
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* noCodex;
      yield* rig.queueOutputs([{ verdict: "built" }]);
      const { whileHistory, once } = yield* host.session(
        forge,
        Effect.gen(function* () {
          const request = "live-only";
          const at = yield* scene(host, request);
          yield* at.core.report(at.original.name, "working");
          yield* (yield* Agents).steer({
            runId: at.runId,
            request,
            agent: at.original.name,
            text: "keep the picker",
            mode: "now",
          });
          const before = (yield* logLines).length;
          yield* at.core.report(at.original.name, "idle");
          yield* tendQueue([]);
          const whileHistory = yield* sendsTo(at.original.name, before);
          yield* tendQueue([at.runId]);
          return { whileHistory, once: yield* sendsTo(at.original.name, before) };
        }),
      );
      expect(whileHistory).toBe(0);
      expect(once).toBe(1);
    }),
  );
});

const acknowledgedBesideUnknown = (queued: boolean) => {
  const host = queued ? codexHost() : watching(rig);
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* noCodex;
      yield* rig.queueOutputs([{ verdict: "built" }]);
      return yield* host.session(
        forge,
        Effect.gen(function* () {
          const request = queued ? "taken-queued" : "taken-direct";
          const at = yield* scene(host, request);
          const steer = (yield* Agents).steer({
            runId: at.runId,
            request,
            agent: at.original.name,
            text: "keep the picker",
            mode: "now",
          });
          if (queued) {
            yield* at.core.report(at.original.name, "working");
            yield* steer;
          }
          const { before, replacement } = yield* at.replaced;
          // WARNING: the queued case records the unknown copy first, the direct case the acknowledged one.
          yield* at.seed(queued ? "unknown" : "acknowledged", queued ? replacement : undefined);
          yield* at.seed(queued ? "acknowledged" : "unknown", queued ? undefined : replacement);
          const told = queued
            ? (yield* tendQueue([at.runId]),
              (yield* readQueue(launchDir(host.dir(), at.runId)).pipe(Effect.orDie))[0]?.result)
            : yield* steer;
          return {
            sends: yield* sendsTo(at.original.name, before),
            told,
            delivery: at.delivery,
          };
        }),
      );
    }),
  );
};

test("a queued steer acknowledged on its first terminal is settled with that receipt despite an unknown copy recorded before it", () =>
  acknowledgedBesideUnknown(true).then(({ sends, told, delivery }) => {
    expect(sends).toBe(0);
    expect(told).toMatchObject({ delivered: true, delivery, observed: true });
  }));

test("a direct steer acknowledged on its first terminal is not sent again despite a newer unknown copy", () =>
  acknowledgedBesideUnknown(false).then(({ sends, told, delivery }) => {
    expect(sends).toBe(0);
    expect(told).toMatchObject({ delivered: true, delivery, observed: true });
  }));

test("a queued steer whose first send core could not observe stays pending, and is sent again once reconciled not-sent", () => {
  const herdr = new Discovering(rig.pluginEnv({ COLLIE_ROOT: ROOT }));
  const host = watching(rig, undefined, { herdr, harness: "codex", model: "default" });
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* noCodex;
      yield* rig.queueOutputs([{ verdict: "built" }]);
      const { sends, waiting, result } = yield* host.session(
        forge,
        Effect.gen(function* () {
          const request = "unobserved-first";
          const at = yield* scene(host, request);
          yield* at.core.report(at.original.name, "working");
          yield* (yield* Agents).steer({
            runId: at.runId,
            request,
            agent: at.original.name,
            text: "keep the picker",
            mode: "now",
          });
          const before = (yield* logLines).length;
          yield* at.core.report(at.original.name, "idle");
          herdr.unobserveNext();
          const queue = readQueue(launchDir(host.dir(), at.runId)).pipe(Effect.orDie);
          yield* tendQueue([at.runId]);
          const waiting = (yield* queue)[0]?.result ?? null;
          yield* at.settle("not-sent");
          yield* tendQueue([at.runId]);
          yield* tendQueue([at.runId]);
          return {
            sends: yield* sendsTo(at.original.name, before),
            waiting,
            result: (yield* queue)[0]?.result,
          };
        }),
      );
      expect(waiting).toBeNull();
      expect(sends).toBe(1);
      expect(result).toMatchObject({ delivered: true, observed: true });
    }),
  );
});
