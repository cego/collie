import * as Arr from "effect/Array";
import { STOP } from "../src/controls";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import type { Action } from "../src/actions";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import type { FakeHc } from "./support/fake-hc";
import { until } from "./support/host";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";
import { hostEnvOf, projectsDrawn, sendsTo } from "./manager.test-utils";

type Voice = Parameters<Effect.Success<ReturnType<typeof frontDoor>>["declare"]>[0];

const doorAs = (world: World, voice: Voice) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    yield* door.declare(voice);
    return door;
  });

type Door = Effect.Success<ReturnType<typeof doorAs>>;

const actAs = (
  door: Door,
  action: Action,
  request: string,
  reasons: { readonly why?: string; readonly evidence?: ReadonlyArray<string> } = {},
) => door.act({ actions: [action], request, ...reasons }).pipe(Effect.map((done) => done[0]));

const managed = (world: World, core: FakeHc) =>
  Effect.gen(function* () {
    const hostEnv = hostEnvOf(world, core);
    const client = yield* connect(world.state, { hostEnv });
    const installation = (yield* hostInstallation(world.state)) ?? "";
    const human = yield* doorAs(world, { frontDoor: "desktop" });
    const project =
      (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
    const terminal = `collie-manager-${project}`;
    core.reportedOnly([terminal]);
    yield* actAs(human, { kind: "manager_open", project }, "open-1");
    yield* core.report(terminal, "idle");
    const task =
      (yield* actAs(human, { kind: "create_task", instruction: "Handle refunds", project }, "t-1"))
        ?.task ?? "";
    const manager = yield* doorAs(world, {
      frontDoor: "agent",
      project: { installation, id: project },
    });
    const start = (request: string, reasons = {}) =>
      actAs(
        manager,
        {
          kind: "start",
          workflow: "attended",
          inputs: { work: "refunds" },
          task,
          workspace: world.project,
        },
        request,
        reasons,
      );
    return { client, hostEnv, human, manager, project, task, terminal, start };
  });

const logOf = (door: Door, project: string, before?: string) =>
  door
    .manager(before === undefined ? { project } : { project, before })
    .pipe(Effect.map((report) => report.log ?? { entries: [], count: 0 }));

const Page = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ id: Schema.String })),
  count: Schema.Finite,
  next: Schema.optionalKey(Schema.String),
});

test("a Manager's start is one log entry with its reasoning, evidence, request, receipt, grant and Stop the Run, once however often it is asked; a failed act is kept with its outcome, a Task post is not, a Task Decision is", () =>
  proves(
    "collie-manager-log-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task, start } = yield* managed(world, core);
        const why = "Refunds have waited two days and nobody is on them.";
        const evidence = ["post-12", "https://forge.example/mr/7"];
        const started = yield* start("m-1", { why, evidence });
        expect(started?.state).toBe("applied");
        const run = started?.run ?? "";

        const [entry] = (yield* logOf(human, project)).entries;
        expect(entry).toMatchObject({
          kind: "acted",
          act: { kind: "start", workflow: "attended", task },
          grant: "start",
          task,
          run,
          why,
          evidence,
          receipt: { request: "m-1:0", state: "applied", note: started?.note },
          undo: { label: "Stop the Run", action: { kind: "stop", run } },
        });
        expect(entry?.undone).toBeUndefined();

        expect((yield* start("m-1", { why, evidence }))?.run).toBe(run);
        expect((yield* logOf(human, project)).count).toBe(1);

        const failed = yield* actAs(
          manager,
          {
            kind: "start",
            workflow: "no-such-workflow",
            inputs: {},
            task,
            workspace: world.project,
          },
          "m-2",
        );
        expect(failed?.state).toBe("failed");
        expect(
          (yield* actAs(manager, { kind: "task_post", task, text: "Looking at refunds." }, "m-3"))
            ?.state,
        ).toBe("applied");
        expect(
          (yield* actAs(
            manager,
            { kind: "task_decision", task, text: "Did not release: release is the human's." },
            "m-4",
          ))?.state,
        ).toBe("applied");

        const log = yield* logOf(human, project);
        expect(log.count).toBe(3);
        expect(Arr.map(log.entries, (one) => one.act?.kind)).toEqual([
          "task_decision",
          "start",
          "start",
        ]);
        const [decided, unstarted] = log.entries;
        expect(decided?.undo).toBeUndefined();
        expect(unstarted).toMatchObject({
          receipt: { request: "m-2:0", state: "failed", note: failed?.note },
        });
        expect(unstarted?.undo).toBeUndefined();
        expect(unstarted?.why).toBeUndefined();
      }),
    ["attended.workflow.ts"],
  ));

test("undo stops the Manager's Run as whoever asks, once however often or however close together it is asked, tells the Manager, and an answer or a stale target keeps its entry as it was", () =>
  proves(
    "collie-manager-undo-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, human, manager, project, task, terminal, start } = yield* managed(
          world,
          core,
        );
        const run = (yield* start("m-1"))?.run ?? "";
        const [first] = (yield* logOf(human, project)).entries;
        const undone = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: first?.id ?? "" },
          "u-1",
        );
        expect(undone?.state).toBe("applied");
        yield* until(
          () => client.run({ runId: run }).pipe(Effect.orDie),
          (view) => (view?.controls ?? []).includes(STOP),
        );
        const [marked] = (yield* logOf(human, project)).entries;
        expect(marked?.undone).toMatchObject({ receipt: { request: "u-1:0", state: "applied" } });
        const told = yield* until(
          () => sendsTo(core, terminal),
          (sent) => Arr.some(sent, Str.includes(first?.id ?? "")),
        );
        expect(Arr.some(told, Str.includes("Stop the Run"))).toBe(true);
        const again = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: first?.id ?? "" },
          "u-2",
        );
        expect(again?.state).toBe("failed");
        expect(again?.note).toContain("already undone");

        const second = (yield* start("m-2"))?.run ?? "";
        const [raced] = (yield* logOf(human, project)).entries;
        expect(raced?.run).toBe(second);
        const both = yield* Effect.all(
          [
            actAs(human, { kind: "manager_undo", project, entry: raced?.id ?? "" }, "u-3"),
            actAs(manager, { kind: "manager_undo", project, entry: raced?.id ?? "" }, "u-4"),
          ],
          { concurrency: "unbounded" },
        );
        expect(Arr.map(both, (one) => one?.state ?? "").sort(Str.localeCompare)).toEqual([
          "applied",
          "failed",
        ]);

        const asked = (yield* human.start({
          project: world.project,
          id: "asks",
          request: "s-asks",
          input: { goal: "refunds" },
          task,
        })).runId;
        yield* until(
          () => client.run({ runId: asked }).pipe(Effect.orDie),
          (view) => (view?.waiting.length ?? 0) > 0,
        );
        expect(
          (yield* actAs(
            manager,
            { kind: "answer", run: asked, choiceId: "q1", answer: "yes" },
            "m-3",
          ))?.state,
        ).toBe("applied");
        const [answered] = (yield* logOf(human, project)).entries;
        expect(answered?.act?.kind).toBe("answer");
        expect(answered?.undo).toBeUndefined();
        const noUndo = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: answered?.id ?? "" },
          "u-5",
        );
        expect(noUndo?.state).toBe("failed");
        expect(noUndo?.note).toContain("cannot be undone");

        const third = (yield* start("m-4"))?.run ?? "";
        const [stale] = (yield* logOf(human, project)).entries;
        expect((yield* actAs(human, { kind: "stop", run: third }, "h-stop"))?.state).toBe(
          "applied",
        );
        const late = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: stale?.id ?? "" },
          "u-6",
        );
        expect(late?.state).toBe("failed");
        const [kept] = (yield* logOf(human, project)).entries;
        expect(kept?.id).toBe(stale?.id);
        expect(kept?.undone).toBeUndefined();
      }),
    ["attended.workflow.ts", "asks.workflow.ts"],
  ));

const idsIn = (text: string) =>
  Arr.flatMap(Str.split(text, "\n"), (line) => {
    const found = /^- (log-\d+) /.exec(line);
    return found === null ? [] : [found[1] ?? ""];
  });

test("the manager RPC, collie project manager --log and the handover agree page by page, and a rotated Manager's first Delivery carries its grants and newest entries, the undone marked and the rest counted", () =>
  proves(
    "collie-manager-log-read-",
    (world, core) =>
      Effect.gen(function* () {
        const { hostEnv, human, manager, project, task, terminal, start } = yield* managed(
          world,
          core,
        );
        const decide = (n: number) =>
          actAs(manager, { kind: "task_decision", task, text: `Decision ${n}.` }, `d-${n}`);
        for (const n of Arr.range(1, 4)) {
          yield* decide(n);
        }
        yield* start("m-1");
        const [started] = (yield* logOf(human, project)).entries;
        yield* actAs(human, { kind: "manager_undo", project, entry: started?.id ?? "" }, "u-1");
        for (const n of Arr.range(5, 22)) {
          yield* decide(n);
        }

        const rpc: Array<string> = [];
        let before: string | undefined;
        do {
          const page = yield* logOf(human, project, before);
          expect(page.count).toBe(23);
          rpc.push(...Arr.map(page.entries, (one) => one.id));
          before = page.next;
        } while (before !== undefined);
        expect(rpc).toHaveLength(23);
        expect(new Set(rpc).size).toBe(23);

        const cli: Array<string> = [];
        let after: string | undefined;
        do {
          const read = yield* collie(
            world,
            [
              "project",
              "manager",
              project,
              "--log",
              ...(after === undefined ? [] : ["--before", after]),
            ],
            hostEnv,
          );
          expect(read.envelope.ok).toBe(true);
          const page = yield* Schema.decodeUnknownEffect(Page)(read.envelope.data);
          cli.push(...Arr.map(page.entries, (one) => one.id));
          after = page.next;
        } while (after !== undefined);
        expect(cli).toEqual(rpc);

        const firstPage = yield* human.read({ tool: "collie_handover", input: { project } });
        const tool = [
          ...idsIn(firstPage),
          ...idsIn(
            yield* human.read({
              tool: "collie_handover",
              input: { project, log_before: rpc[19] ?? "" },
            }),
          ),
        ];
        expect(tool).toEqual(rpc);
        expect(firstPage).toContain("Undone by");

        expect((yield* actAs(human, { kind: "manager_rotate", project }, "r-1"))?.state).toBe(
          "applied",
        );
        const [seed] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => Arr.some(sent, Str.includes("rotated")),
        ).pipe(Effect.map(Arr.filter(Str.includes("rotated"))));
        expect(seed).toContain("start: own");
        expect(idsIn(seed ?? "")).toEqual(rpc.slice(0, 20));
        expect(seed).toContain(`${started?.id} `);
        expect(seed).toContain("Undone by");
        expect(seed).toContain("3 older");
        const drawn = yield* (yield* projectsDrawn(world))(
          (one) => one?.manager?.log?.count === 23,
          project,
        );
        expect(drawn?.manager?.log?.latest).toBe(rpc[0]);
      }),
    ["attended.workflow.ts"],
  ));
