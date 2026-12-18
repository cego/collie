import { Herdr } from "../src/herdr";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { PlatformServices } from "../src/platform";
import * as Arr from "effect/Array";
import { Effect, Fiber, FileSystem, Layer, Tracer } from "effect";
import type { Scope } from "effect";
import { Rig } from "./support/recorder";
import { fastForward, runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures, until } from "./support/host";
import { agentsLayer } from "../src/agents";
import { Registry, evidenceDir, foundationLayer, registryLayer, runDir } from "../src/engine";
import type { HostServices } from "../src/engine";
import { CardRows } from "../src/card-rows";
import { HOLD, STOP } from "../src/controls";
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
  settleTries?: number,
) =>
  run.pipe(
    Effect.provide(
      registryLayer(env().stateDir, {
        placing: { herdr: new Herdr(env()), env: env() },
        settleTries,
      }).pipe(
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

const traced = <A, E, R>(effect: Effect.Effect<A, E, R>, ...names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const seen = new Set<string>();
    const tracer = Tracer.make({
      span: (options) => {
        seen.add(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    const fiber = yield* effect.pipe(Effect.withTracer(tracer), Effect.forkScoped);
    const reached = Arr.map(names, (name) =>
      until(
        () => Effect.sync(() => seen.has(name)),
        (yes) => yes,
      ),
    );
    return { fiber, reached };
  });

test("a Heal queued behind a release's wake is refused once that wake parks its Run elsewhere", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const fs = yield* FileSystem.FileSystem;
        const gate = (name: string) => `${rig.root}/${name}`;
        const startRun = (file: string, input: Record<string, string>, request: string) =>
          Effect.gen(function* () {
            const generation = yield* registry.load(`${fixtures}/${file}`);
            const { runId } = yield* registry.start({
              generation,
              request,
              project: rig.projectDir,
              input,
              text: {},
              task: null,
            });
            return runId;
          });
        const asleep = (runId: string) =>
          until(
            () => registry.view(runId),
            (view) => view?.status.status === "suspended",
          );
        const stop = (runId: string) => registry.control({ runId, control: STOP, set: true });

        const first = yield* startRun("held-wake.workflow.ts", { gate: gate("first") }, "first");
        const second = yield* startRun("held-wake.workflow.ts", { gate: gate("second") }, "second");
        yield* fs.writeFileString(gate("parked"), "");
        const runId = yield* startRun(
          "reparks.workflow.ts",
          {
            gate: gate("parked"),
            first: "checkout-dirty-collie",
            second: "remote-unavailable",
          },
          "healed",
        );
        yield* asleep(first);
        yield* asleep(second);
        const shown = yield* until(
          () => registry.view(runId),
          (view) => view?.park != null && view.status.status === "pending",
        );
        const park = shown!.park!.id;
        yield* registry.control({ runId, control: HOLD, set: true });

        yield* fs.writeFileString(gate("first"), "");
        yield* fs.writeFileString(gate("second"), "");
        const blocker = yield* traced(stop(first), "Engine.wake");
        yield* blocker.reached[0]!;
        const release = yield* traced(
          registry.control({ runId, control: HOLD, set: false }),
          "Engine.applyControl",
          "Engine.wake",
        );
        yield* release.reached[0]!;
        const after = yield* traced(stop(second), "Engine.applyControl", "Engine.wake");
        yield* after.reached[0]!;
        const heal = yield* traced(
          takeUp({ registry, stateDir: env().stateDir }, shown!, undefined, park),
          "Engine.applyControl",
          "Engine.wake",
        );
        yield* heal.reached[0]!;

        yield* fs.remove(gate("first"));
        yield* release.reached[1]!;
        yield* after.reached[1]!;
        yield* fs.remove(gate("second"));
        yield* heal.reached[1]!;
        yield* fs.remove(gate("parked"));

        const healed = yield* Fiber.join(heal.fiber);
        expect(healed).toMatchObject({ applied: false });
        expect(healed.detail).toContain(`has left park ${park}`);
        const parked = yield* registry.view(runId);
        expect(parked?.park?.cause).toBe("remote-unavailable");
        expect(parked?.parked).not.toBeNull();
      }),
      1_000_000,
    ),
  ));

test("a resume that names a particular recovery park on a child still addresses that park, not its root", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const generation = yield* registry.load(`${fixtures}/parks-with-findings.workflow.ts`);
        const { runId: rootId } = yield* registry.start({
          generation,
          request: "root",
          project: rig.projectDir,
          input: { role: "parent", findings: 0, mode: "park", cause: "output-absent" },
          text: {},
          task: null,
        });
        const childId = `${rootId}.kid`;
        const child = yield* until(
          () => registry.view(childId),
          (view) => view?.park != null && view.status.status === "suspended",
        );
        const park = child!.park!.id;
        yield* appendMetric(evidenceDir(env().stateDir, childId), {
          at: child!.park!.since ?? child!.created,
          kind: "recovery",
          subject: "",
          value: 0,
          note: "",
          cause: child!.park!.cause,
          action: "resumed",
          outcome: "claimed",
          park,
          entries: Arr.filter(
            yield* readStepLines(runDir(env().stateDir, childId)),
            (line) => line.kind === "entry",
          ).length,
        });
        const recovered = yield* takeUp({ registry, stateDir: env().stateDir }, child!, park);
        expect(recovered).toMatchObject({ runId: childId, applied: true });
      }),
    ),
  ));

test("resuming an independent child of a stopped parent resumes only the child and leaves the parent stopped", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const asks = yield* registry.load(`${fixtures}/asks.workflow.ts`);
        const { runId: parentId } = yield* registry.start({
          generation: asks,
          request: "parent-stop",
          project: rig.projectDir,
          input: { goal: "parent" },
          text: {},
          task: null,
        });
        yield* until(
          () => registry.view(parentId),
          (view) => view?.status.status === "suspended",
        );
        yield* registry.control({ runId: parentId, control: STOP, set: true, alone: true });

        const { runId: childId } = yield* registry.start({
          generation: asks,
          request: "child-independent",
          project: rig.projectDir,
          input: { goal: "child" },
          text: {},
          task: null,
          parent: parentId,
        });
        yield* until(
          () => registry.view(childId),
          (view) => view?.status.status === "suspended",
        );
        yield* registry.control({ runId: childId, control: STOP, set: true });

        const childView = yield* registry.view(childId);
        const resumed = yield* takeUp({ registry, stateDir: env().stateDir }, childView!);
        expect(resumed).toMatchObject({ runId: childId, applied: true });
        expect((yield* registry.view(childId))?.controls).not.toContain(STOP);
        expect((yield* registry.view(parentId))?.controls).toContain(STOP);
      }),
    ),
  ));

test("resuming an actively awaited child still redirects to its awaiting parent", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const generation = yield* registry.load(`${fixtures}/parks-with-findings.workflow.ts`);
        const { runId: rootId } = yield* registry.start({
          generation,
          request: "awaited-root",
          project: rig.projectDir,
          input: { role: "parent", findings: 0, mode: "park", cause: "output-absent" },
          text: {},
          task: null,
        });
        const childId = `${rootId}.kid`;
        const child = yield* until(
          () => registry.view(childId),
          (view) => view?.park != null && view.status.status === "suspended",
        );
        yield* until(
          () => registry.view(rootId),
          (view) => view?.status.status === "suspended",
        );
        const resumed = yield* takeUp({ registry, stateDir: env().stateDir }, child!);
        expect(resumed).toMatchObject({ runId: rootId, applied: true });
      }),
    ),
  ));
