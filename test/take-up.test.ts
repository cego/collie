import { Herdr } from "../src/herdr";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { PlatformServices } from "../src/platform";
import * as Arr from "effect/Array";
import { Effect, FileSystem, Layer, Tracer } from "effect";
import type { Scope } from "effect";
import { Rig } from "./support/recorder";
import { fastForward, runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures, until } from "./support/host";
import { agentsLayer } from "../src/agents";
import { Registry, evidenceDir, foundationLayer, registryLayer, runDir } from "../src/engine";
import type { HostServices } from "../src/engine";
import { CardRows } from "../src/card-rows";
import { STOP } from "../src/controls";
import type { Records } from "../src/records";
import { takeUp } from "../src/take-up";
import { appendMetric } from "../src/metrics";
import { readStepLines } from "../src/steps";

const ROOT = new URL("../", import.meta.url).pathname;

let rig: Rig;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const env = () => rig.pluginEnv({ COLLIE_ROOT: ROOT });

const runEffect = <A, E>(effect: Effect.Effect<A, E, PlatformServices | Records>) =>
  runLive(fastForward(effect));

const hosted = <A, E>(
  run: Effect.Effect<A, E, Registry | HostServices | PlatformServices | Records | Scope.Scope>,
) =>
  run.pipe(
    Effect.provide(
      registryLayer(env().stateDir, { placing: { herdr: new Herdr(env()), env: env() } }).pipe(
        Layer.provideMerge(
          agentsLayer({
            dir: env().stateDir,
            env: env(),
            herdr: new Herdr(env()),
            harness: "claude",
            model: "opus",
            permissions: "auto",
            compactAtTokens: 0,
            pollMs: 20,
            collectMs: 60_000,
          }),
        ),
        Layer.provideMerge(foundationLayer({ dir: env().stateDir, userDir: rig.userDir })),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

test("a resume that sends nothing still makes its archived Task Live again", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const asks = yield* registry.load(`${fixtures}/asks.workflow.ts`);
        const { runId } = yield* registry.start({
          generation: asks,
          request: "r1",
          project: rig.projectDir,
          input: { goal: "pick" },
          text: {},
          task: null,
        });
        yield* until(
          () => registry.view(runId),
          (view) => view?.status.status === "suspended",
        );
        yield* registry.control({ runId, control: STOP, set: true });
        const cardRows = yield* CardRows;
        yield* cardRows.write([], [], [{ task: runId, at: 1 }]);

        const view = yield* registry.view(runId);
        expect((yield* takeUp({ registry, stateDir: env().stateDir }, view!)).applied).toBe(true);
        expect((yield* cardRows.archive).get(runId)?.archived).toBeNull();
      }),
    ),
  ));

const viewsReadBy = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let views = 0;
    const tracer = Tracer.make({
      span: (options) => {
        views += options.name === "Engine.viewOf" ? 1 : 0;
        return new Tracer.NativeSpan(options);
      },
    });
    const result = yield* Effect.result(effect.pipe(Effect.withTracer(tracer)));
    return { result, views };
  });

test("a resume reads no view beyond the one it was asked with", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const asks = yield* registry.load(`${fixtures}/asks.workflow.ts`);
        const { runId } = yield* registry.start({
          generation: asks,
          request: "r1",
          project: rig.projectDir,
          input: { goal: "pick" },
          text: {},
          task: null,
        });
        yield* until(
          () => registry.view(runId),
          (view) => view?.status.status === "suspended",
        );
        const asking = yield* registry.view(runId);
        const healed = yield* viewsReadBy(
          takeUp({ registry, stateDir: env().stateDir }, asking!, undefined, "park-1"),
        );
        expect(healed.result).toMatchObject({ success: { applied: false } });
        expect(healed.views).toBe(0);

        yield* registry.control({ runId, control: STOP, set: true });
        const stopped = yield* registry.view(runId);
        const resumed = yield* viewsReadBy(
          takeUp({ registry, stateDir: env().stateDir }, stopped!),
        );
        expect(resumed.result).toMatchObject({ success: { applied: true } });
        expect(resumed.views).toBe(0);
      }),
    ),
  ));

const parkedRun = Effect.gen(function* () {
  const registry = yield* Registry;
  const rechecks = yield* registry.load(`${fixtures}/rechecks.workflow.ts`);
  const { runId } = yield* registry.start({
    generation: rechecks,
    request: "r1",
    project: rig.projectDir,
    input: { cause: "checkout-dirty-collie", file: `${rig.root}/absent`, mr: "" },
    text: {},
    task: null,
  });
  const view = yield* until(
    () => registry.view(runId),
    (view) => view?.park != null && view.status.status === "suspended",
  );
  return { registry, view: view! };
});

test("a Heal's resume is refused when its Run has left the park it was shown in", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const { registry, view } = yield* parkedRun;
        const earlier = { ...view, park: { ...view.park!, id: "earlier-park" } };
        const healed = yield* takeUp(
          { registry, stateDir: env().stateDir },
          earlier,
          undefined,
          "earlier-park",
        );
        expect(healed).toMatchObject({ applied: false });
        expect(healed.detail).toContain("has left park earlier-park");
      }),
    ),
  ));

test("an automatic recovery reads no view beyond the one it was asked with", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const { registry, view } = yield* parkedRun;
        const park = view.park!.id;
        yield* appendMetric(evidenceDir(env().stateDir, view.runId), {
          at: view.park!.since ?? view.created,
          kind: "recovery",
          subject: "",
          value: 0,
          note: "",
          cause: view.park!.cause,
          action: "resumed",
          outcome: "claimed",
          park,
          entries: Arr.filter(
            yield* readStepLines(runDir(env().stateDir, view.runId)),
            (line) => line.kind === "entry",
          ).length,
        });
        const recovered = yield* viewsReadBy(registry.resume(view.runId, park));
        expect(recovered.result).toMatchObject({ success: { applied: true } });
        expect(recovered.views).toBe(0);
      }),
    ),
  ));
