import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Deferred, Effect, FileSystem, Result, Schema, flow } from "effect";
import { Herdr } from "../src/herdr";
import type { PluginEnv } from "../src/env";
import type { PlatformServices } from "../src/platform";
import { launchDir, readLaunches } from "../src/launches";
import { RELAUNCH, RunRecords } from "../src/run-records";
import { Collecting } from "../src/collecting";
import { Rig } from "./support/recorder";
import { runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { exec } from "./support/command";
import { FakeBin } from "./support/bin";
import { fixtures } from "./support/host";
import { ROOT, until, watching } from "./support/watching";
import type { ForgeModel } from "./support/forge";
import { collie, proves } from "./support/world";
import { connect } from "../src/host";
import { readEnv } from "../src/env";

const encode = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };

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

type Host = ReturnType<typeof watching>;

type Hosted = Effect.Services<Parameters<Host["session"]>[1]>;

const hosting = <A, E, F = never>(
  outputs: ReadonlyArray<Schema.Json>,
  body: (on: Host) => Effect.Effect<A, E, Hosted>,
  options: {
    readonly herdr?: Herdr;
    readonly after?: (value: A) => Effect.Effect<void, F, PlatformServices>;
  } = {},
) => {
  const codex = { harness: "codex", model: "default" };
  const on = watching(
    rig,
    undefined,
    options.herdr === undefined ? codex : { ...codex, herdr: options.herdr },
  );
  return on.runEffect(
    Effect.gen(function* () {
      const forge = yield* on.gitlab(NO_FORGE);
      const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/codex-bin`), (made) =>
        made.restore(),
      );
      yield* bin.add("codex", "exit 1");
      yield* rig.queueOutputs(outputs);
      const value = yield* on.session(forge, body(on));
      if (options.after !== undefined) {
        yield* options.after(value);
      }
    }).pipe(Effect.orDie),
  );
};

// WARNING: holds every pane kill until released, so an end cannot finish before the test lets it.
class KillsHeld extends Herdr {
  readonly asked = Deferred.makeUnsafe<void>();

  constructor(
    env: PluginEnv,
    readonly held: Deferred.Deferred<void>,
  ) {
    super(env);
  }

  override terminalKill(address: string) {
    return Deferred.succeed(this.asked, undefined).pipe(
      Effect.andThen(Deferred.await(this.held)),
      Effect.andThen(super.terminalKill(address)),
    );
  }
}

// WARNING: the fake agent answers one prompt at a time, so one reading this gate holds every answer after it.
const GATE = "gate";
const gated = (output: Schema.Json) => ({
  writes: [],
  sh: `read line < ${GATE}`,
  output,
});
const gate = Effect.suspend(() => exec(["mkfifo", `${rig.root}/${GATE}`]));
const openGate = Effect.suspend(() => exec(["sh", "-c", 'echo go > "$0"', `${rig.root}/${GATE}`]));

const alive = Effect.suspend(() =>
  new Herdr(rig.pluginEnv({ COLLIE_ROOT: ROOT }))
    .agentList()
    .pipe(Effect.orDie, Effect.map(Arr.map((one) => one.name))),
);

const killed = Effect.map(
  Effect.suspend(() => rig.cmds()),
  (cmds) => Arr.filter(cmds, (cmd) => cmd === "terminal.kill").length,
);

const logOf = (runId: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(`${launchDir(rig.pluginEnv().stateDir, runId)}/agents.log`),
  ).pipe(Effect.orElseSucceed(() => ""));

const agentOf = (runId: string, operation: string) =>
  Effect.map(
    until(
      () => readLaunches(runId),
      (launches) => Arr.some(launches, (one) => one.operation === operation),
    ),
    (launches) =>
      Option.getOrThrow(Arr.findLast(launches, (one) => one.operation === operation)).agent,
  );

type Next = "ask" | "park" | "hold" | "again";

const begun = (on: Host, request: string, build: boolean, next: Next, reviewers = 1) =>
  on.started(`${fixtures}/accepted-waits.workflow.ts`, request, {
    work: request,
    build,
    reviewers,
    next,
  });

const suspended = (on: Host, runId: string) =>
  until(
    () => on.status(runId),
    (view) => view?.status.status === "suspended",
  );

const waiting = (on: Host, request: string, build: boolean, park: boolean) =>
  Effect.gen(function* () {
    const { runId } = yield* begun(on, request, build, park ? "park" : "ask");
    yield* suspended(on, runId);
    return runId;
  });

// WARNING: the accepted fact goes last, once its agent's end is over.
const closed = (runId: string, agent: string) =>
  until(
    () => RunRecords.use((records) => records.fact(runId, `accepted/${agent}`)),
    (fact) => fact === null,
  );

const BUILT = { verdict: "built" };
const CLEAN = { verdict: "clean" };

for (const park of [false, true]) {
  test(`an accepted reviewer closes once its Run ${park ? "parks" : "waits on a person"}, and the agent at work stays`, () =>
    hosting([BUILT, CLEAN], (on) =>
      Effect.gen(function* () {
        const runId = yield* waiting(on, park ? "parks" : "waits", true, park);
        const reviewer = yield* agentOf(runId, "review");
        const builder = yield* agentOf(runId, "build");
        yield* closed(runId, reviewer);
        expect(yield* logOf(runId)).toContain(`${reviewer} ended: its part was accepted`);
        const names = yield* alive;
        expect(names).not.toContain(reviewer);
        expect(names).toContain(builder);
      }),
    ));
}

test("an accepted agent the Run's steer reaches stays while its Run waits", () =>
  hosting([CLEAN], (on) =>
    Effect.gen(function* () {
      const runId = yield* waiting(on, "alone", false, false);
      const reviewer = yield* agentOf(runId, "review");
      yield* until(
        () => logOf(runId),
        Str.includes(`${reviewer} kept after its part was accepted`),
      );
      expect(yield* alive).toContain(reviewer);
      expect(yield* killed).toBe(0);
    }),
  ));

test("a Run with several accepted agents reads as suspended before any of them has ended", () => {
  const kills = Deferred.makeUnsafe<void>();
  return hosting(
    [BUILT, gated(CLEAN), CLEAN],
    (on) =>
      Effect.gen(function* () {
        yield* gate;
        const { runId } = yield* begun(on, "several", true, "ask", 2);
        const reviewers = yield* Effect.all([agentOf(runId, "review"), agentOf(runId, "review-2")]);
        const builder = yield* agentOf(runId, "build");
        yield* openGate;
        yield* suspended(on, runId);
        expect(yield* logOf(runId)).not.toContain("ended:");
        yield* Deferred.succeed(kills, undefined);
        yield* until(
          () => logOf(runId),
          (log) =>
            Arr.every(reviewers, (one) => Str.includes(`${one} ended: its part was accepted`)(log)),
        );
        const names = yield* alive;
        expect(Arr.intersection(names, reviewers)).toEqual([]);
        expect(names).toContain(builder);
      }),
    { herdr: new KillsHeld(rig.pluginEnv({ COLLIE_ROOT: ROOT }), kills) },
  );
});

test("an end left over from a wait goes first, so the agent its Run launches once answered stays", () => {
  const kills = Deferred.makeUnsafe<void>();
  const herdr = new KillsHeld(rig.pluginEnv({ COLLIE_ROOT: ROOT }), kills);
  const launchOf = (runId: string, operation: string) =>
    Effect.map(readLaunches(runId), (launches) =>
      Option.getOrThrow(Arr.findLast(launches, (one) => one.operation === operation)),
    );
  return hosting(
    [BUILT, CLEAN, CLEAN],
    (on) =>
      Effect.gen(function* () {
        const door = yield* on.door;
        const { runId } = yield* begun(on, "again", true, "again");
        yield* suspended(on, runId);
        const first = yield* launchOf(runId, "review");
        yield* Deferred.await(herdr.asked);
        const sent = Effect.map(
          Effect.suspend(() => rig.cmds()),
          (cmds) => Arr.filter(cmds, (cmd) => cmd === "terminal.send").length,
        );
        const before = yield* sent;
        yield* door.answer({ runId, decision: "next", value: "Carry on", request: "again-next" });
        // WARNING: without its turn the Run gives the work to the agent the end is still closing.
        yield* until(
          () => Effect.all([logOf(runId), sent]),
          ([log, now]) => Str.includes("still under way; waiting for it")(log) || now > before,
        );
        yield* Deferred.succeed(kills, undefined);
        yield* until(
          () => logOf(runId),
          Str.includes(`${first.agent} ended: its part was accepted`),
        );
        yield* until(
          () => on.status(runId),
          (view) => view?.status.status === "complete",
        );
        const again = yield* launchOf(runId, "re-review");
        expect(again.agent).toBe(first.agent);
        expect(again.terminalId).not.toBe(first.terminalId);
        expect(yield* alive).toContain(first.agent);
      }),
    { herdr },
  );
});

test("a host going down closes no accepted agent of its Run still at work", () =>
  hosting(
    [BUILT, CLEAN],
    (on) =>
      Effect.gen(function* () {
        const { runId } = yield* begun(on, "down", true, "hold");
        const reviewer = yield* agentOf(runId, "review");
        yield* until(
          () => RunRecords.use((records) => records.fact(runId, `accepted/${reviewer}`)),
          (fact) => fact !== null,
        );
        return { runId, reviewer };
      }),
    {
      after: ({ runId, reviewer }) =>
        Effect.gen(function* () {
          expect(yield* alive).toContain(reviewer);
          expect(yield* logOf(runId)).not.toContain(`${reviewer} ended`);
          expect(yield* killed).toBe(0);
        }),
    },
  ));

test("end-agent ends one agent of a waiting Run and clears its relaunch, refusing a stranger and one with a step going out", () =>
  hosting([BUILT, CLEAN], (on) =>
    Effect.gen(function* () {
      const door = yield* on.door;
      const runId = yield* waiting(on, "ends", true, false);
      const builder = yield* agentOf(runId, "build");
      yield* closed(runId, yield* agentOf(runId, "review"));
      const relaunch = RunRecords.use((records) => records.control(RELAUNCH, runId, builder));
      expect(yield* relaunch).not.toBeNull();
      const before = yield* killed;

      const stranger = yield* door
        .endAgent({ runId, agent: "someone-else", request: "end-stranger" })
        .pipe(Effect.flip);
      expect(stranger.reason).toContain(`someone-else is not one of ${runId}'s agents`);
      const busy = yield* (yield* Collecting)
        .during(runId, builder, door.endAgent({ runId, agent: builder, request: "end-busy" }))
        .pipe(Effect.flip);
      expect(busy.reason).toContain("step going out");
      expect(yield* killed).toBe(before);
      expect(yield* alive).toContain(builder);

      const ended = yield* door.endAgent({ runId, agent: builder, request: "end-builder" });
      expect(ended).toMatchObject({ ended: true });
      expect(yield* alive).not.toContain(builder);
      expect(yield* relaunch).toBeNull();
      expect(yield* logOf(runId)).toContain(`${builder} ended: it was ended by hand`);
    }),
  ));

test("end-agent refuses the agent at work while its Output is still owed", () =>
  hosting([null], (on) =>
    Effect.gen(function* () {
      const door = yield* on.door;
      const { runId } = yield* begun(on, "owed", true, "ask");
      const builder = yield* agentOf(runId, "build");
      const collecting = yield* Collecting;
      yield* until(
        () => collecting.has(runId, builder),
        (sending) => !sending,
      );
      const refused = yield* door
        .endAgent({ runId, agent: builder, request: "end-owed" })
        .pipe(Effect.flip);
      expect(refused.reason).toContain("work in flight");
      expect(yield* alive).toContain(builder);
    }),
  ));

test("collie run end-agent ends one agent of a waiting Run, and refuses one that is not the Run's", () =>
  proves(
    "collie-end-agent-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${world.home}/outputs.json`, encode([BUILT, CLEAN]));
        // WARNING: the host a client spawns inherits this process's environment.
        const set = { COLLIE_STATE_DIR: world.state, COLLIE_USER_DIR: world.config };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const before = { ...Bun.env };
            Object.assign(Bun.env, set);
            return before;
          }),
          (before) =>
            Effect.sync(() => {
              for (const key of Rec.keys(set)) {
                if (before[key] === undefined) {
                  delete Bun.env[key];
                } else {
                  Bun.env[key] = before[key];
                }
              }
            }),
        );
        const client = yield* connect(world.state);
        const { runId } = yield* client.start({
          project: world.project,
          id: "accepted-waits",
          request: "start",
          input: { work: "it", build: true, reviewers: 1, next: "ask" },
        });
        yield* until(
          () => client.status({ runId }),
          (status) => status.status === "suspended",
        );
        const coreAgents = new Herdr(readEnv({ HC_SOCKET: core.socketPath })).agentList();
        const [builder] = yield* until(
          () =>
            Effect.map(
              coreAgents,
              Arr.map((one) => one.name),
            ),
          (names) => names.length === 1,
        );

        const stranger = yield* collie(world, ["run", "end-agent", runId, "someone-else"]);
        expect(stranger.envelope.ok).toBe(false);
        expect(encode(stranger.envelope)).toContain("is not one of");
        const ended = yield* collie(world, ["run", "end-agent", runId, builder!]);
        expect(ended.envelope).toMatchObject({ ok: true, data: { agent: builder, ended: true } });
        expect(yield* coreAgents).toEqual([]);
      }).pipe(Effect.orDie),
    ["accepted-waits.workflow.ts"],
  ));
