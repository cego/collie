import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Result, Schema, flow } from "effect";
import { Herdr } from "../src/herdr";
import { launchDir, readLaunches } from "../src/launches";
import { RELAUNCH, RunRecords } from "../src/run-records";
import { Collecting } from "../src/collecting";
import { Rig } from "./support/recorder";
import { runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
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

const hosting = <E>(
  outputs: ReadonlyArray<Schema.Json>,
  body: (on: Host) => Effect.Effect<void, E, Hosted>,
) => {
  const on = watching(rig, undefined, { harness: "codex", model: "default" });
  return on.runEffect(
    Effect.gen(function* () {
      const forge = yield* on.gitlab(NO_FORGE);
      const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/codex-bin`), (made) =>
        made.restore(),
      );
      yield* bin.add("codex", "exit 1");
      yield* rig.queueOutputs(outputs);
      yield* on.session(forge, body(on));
    }).pipe(Effect.orDie),
  );
};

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

const begun = (on: Host, request: string, build: boolean, park: boolean) =>
  on.started(`${fixtures}/accepted-waits.workflow.ts`, request, { work: request, build, park });

const waiting = (on: Host, request: string, build: boolean, park: boolean) =>
  Effect.gen(function* () {
    const { runId } = yield* begun(on, request, build, park);
    yield* until(
      () => on.status(runId),
      (view) => view?.status.status === "suspended",
    );
    return runId;
  });

const BUILT = { verdict: "built" };
const CLEAN = { verdict: "clean" };

for (const park of [false, true]) {
  test(`an accepted reviewer closes once its Run ${park ? "parks" : "waits on a person"}, and the agent at work stays`, () =>
    hosting([BUILT, CLEAN], (on) =>
      Effect.gen(function* () {
        const runId = yield* waiting(on, park ? "parks" : "waits", true, park);
        const reviewer = yield* agentOf(runId, "review");
        const builder = yield* agentOf(runId, "build");
        yield* until(() => logOf(runId), Str.includes(`${reviewer} ended: its part was accepted`));
        const names = yield* alive;
        expect(names).not.toContain(reviewer);
        expect(names).toContain(builder);
        expect(
          yield* RunRecords.use((records) => records.fact(runId, `accepted/${reviewer}`)),
        ).toBeNull();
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

test("end-agent ends one agent of a waiting Run and clears its relaunch, refusing a stranger and one with a step going out", () =>
  hosting([BUILT, CLEAN], (on) =>
    Effect.gen(function* () {
      const door = yield* on.door;
      const runId = yield* waiting(on, "ends", true, false);
      const builder = yield* agentOf(runId, "build");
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
      const { runId } = yield* begun(on, "owed", true, false);
      const builder = yield* agentOf(runId, "build");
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
          input: { work: "it", build: true, park: false },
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
