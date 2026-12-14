import * as Arr from "effect/Array";
import { STOP } from "../src/controls";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, Fiber, FileSystem, Layer, Schema, Stream } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { logPut, managerLogLayer } from "../src/manager-log";
import { storeLayer } from "../src/store";
import { runEffect } from "./support/effect";
import type { Action } from "../src/actions";
import { readAudit } from "../src/audit";
import { runDir } from "../src/engine";
import { boardTableWrites, connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import type { FakeHc } from "./support/fake-hc";
import { FakeBin } from "./support/bin";
import { forgeOnPath, serveForges } from "./support/forge";
import { until } from "./support/host";
import { hostRecords } from "./support/records";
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

const managed = (world: World, core: FakeHc, env: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const hostEnv = { ...hostEnvOf(world, core), ...env };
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

const trailOf = (state: string, runId: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    hostRecords(
      state,
      readAudit(runDir(state, runId)).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
    ),
  );

const proposeAs = (door: Door, action: Action, request: string) =>
  door.propose({ herd: "payments", interpretation: action.kind, actions: [action], request });

const newest = (door: Door, project: string) =>
  Effect.map(logOf(door, project), (page) => page.entries[0]);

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
          () => Effect.andThen(core.report(terminal, "idle"), sendsTo(core, terminal)),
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
        expect(firstPage).toContain("Decision 22.");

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

test("an undo is carried out as whoever asks: a Manager whose heal grant asks cannot undo its start, its own undo is kept in the log, and the human's stop is on the Run's audit as theirs", () =>
  proves(
    "collie-manager-undo-as-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, start } = yield* managed(world, core);
        const run = (yield* start("m-1"))?.run ?? "";
        const started = yield* newest(human, project);
        const entry = started?.id ?? "";
        yield* actAs(human, { kind: "manager_set", project, grants: { heal: "ask" } }, "s-1");
        const refused = yield* actAs(manager, { kind: "manager_undo", project, entry }, "m-u1", {
          why: "Started the wrong work.",
        });
        expect(refused?.state).toBe("failed");
        expect(refused?.note).toContain("heal");
        const [asked, kept] = (yield* logOf(human, project)).entries;
        expect(asked).toMatchObject({
          act: { kind: "manager_undo", project, entry },
          why: "Started the wrong work.",
          receipt: { request: "m-u1:0", state: "failed" },
        });
        expect(asked?.undo).toBeUndefined();
        expect(kept?.id).toBe(entry);
        expect(kept?.undone).toBeUndefined();

        expect((yield* actAs(human, { kind: "manager_undo", project, entry }, "u-1"))?.state).toBe(
          "applied",
        );
        const [, undone] = (yield* logOf(human, project)).entries;
        expect(undone?.undone?.by).toBe("human:u-1:0");
        const stops = Arr.filter(yield* trailOf(world.state, run), (line) =>
          Str.startsWith("stop")(line.operation),
        );
        expect(Arr.map(stops, (line) => [line.actor.origin, line.actor.requestId])).toEqual([
          ["desktop", "u-1:0"],
        ]);
      }),
    ["attended.workflow.ts"],
  ));

test("an undo reverses only what the Manager changed, and nothing once it has changed again: a star it found, a Schedule added again, Tasks filed again", () =>
  proves(
    "collie-manager-undo-stale-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const undo = (entry: string | undefined, request: string) =>
          actAs(human, { kind: "manager_undo", project, entry: entry ?? "" }, request);

        yield* actAs(human, { kind: "project_star", project }, "h-s1");
        expect((yield* actAs(manager, { kind: "project_star", project }, "m-s1"))?.state).toBe(
          "applied",
        );
        expect((yield* newest(human, project))?.undo).toBeUndefined();
        yield* actAs(human, { kind: "project_unstar", project }, "h-u1");
        yield* actAs(manager, { kind: "project_star", project }, "m-s2");
        const starred = yield* newest(human, project);
        expect(starred?.undo?.label).toBe("Unstar it");
        yield* actAs(human, { kind: "project_unstar", project }, "h-u2");
        yield* actAs(human, { kind: "project_star", project }, "h-s2");
        expect((yield* undo(starred?.id, "u-1"))?.state).toBe("failed");

        const daily: Action = {
          kind: "schedule_add",
          name: "daily",
          cron: "0 7 * * *",
          start: { workflow: "attended", workspace: world.project, inputs: { work: "refunds" } },
        };
        expect((yield* proposeAs(manager, daily, "m-a1")).ok).toBe(true);
        const added = yield* newest(human, project);
        expect(added?.undo?.action).toMatchObject({ kind: "schedule_remove", name: "daily" });
        yield* proposeAs(human, { kind: "schedule_remove", name: "daily" }, "h-r1");
        yield* proposeAs(human, { ...daily, cron: "0 22 * * *" }, "h-a1");
        expect((yield* undo(added?.id, "u-2"))?.state).toBe("failed");
        expect(
          (yield* proposeAs(human, { kind: "schedule_remove", name: "daily" }, "h-r2")).ok,
        ).toBe(true);

        const books =
          (yield* actAs(human, { kind: "project_create", name: "Books" }, "p-2"))?.project ?? "";
        const other =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Handle chargebacks", project },
            "t-2",
          ))?.task ?? "";
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const toBooks = { installation, id: books };
        const filed = yield* actAs(
          manager,
          {
            kind: "task_file",
            filings: [
              { task, project: toBooks },
              { task: other, project: toBooks },
            ],
          },
          "m-f1",
        );
        expect(filed?.state).toBe("applied");
        const moved = yield* newest(human, project);
        expect(moved?.receipt?.filed).toHaveLength(2);
        yield* actAs(
          human,
          { kind: "task_file", filings: [{ task, project: { installation, id: project } }] },
          "h-f1",
        );
        expect((yield* undo(moved?.id, "u-3"))?.state).toBe("failed");
        expect((yield* newest(human, project))?.undone).toBeUndefined();
        const still = yield* actAs(
          human,
          { kind: "task_file", filings: [{ task: other, project: toBooks }] },
          "h-f2",
        );
        expect(still?.filed?.[0]?.result).toBe("already");
      }),
    ["attended.workflow.ts"],
  ));

test("a hold before a Step is undone by lifting that Step's pause, so the Run goes on through it", () =>
  proves(
    "collie-manager-undo-step-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { client, human, manager, project, task } = yield* managed(world, core);
        const dir = `${world.home}/steps`;
        yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
        const run = (yield* human.start({
          project: world.project,
          id: "held-step",
          request: "s-1",
          input: { dir },
          task,
        })).runId;
        yield* until(
          () => fs.exists(`${dir}/one`).pipe(Effect.orDie),
          (entered) => entered,
        );
        expect((yield* actAs(manager, { kind: "hold", run, before: "two" }, "m-h1"))?.state).toBe(
          "applied",
        );
        const held = yield* newest(human, project);
        expect(held?.undo?.action).toEqual({ kind: "release", run, before: "two" });
        expect(
          (yield* actAs(human, { kind: "manager_undo", project, entry: held?.id ?? "" }, "u-1"))
            ?.state,
        ).toBe("applied");
        yield* fs.writeFileString(`${dir}/open`, "").pipe(Effect.orDie);
        yield* until(
          () => client.run({ runId: run }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
      }),
    ["held-step.workflow.ts"],
  ));

test("an act asked again keeps the entry first written, and its why is the reason on the Run's audit, beside the receipt the Manager got", () =>
  proves(
    "collie-manager-log-replay-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, start } = yield* managed(world, core);
        const run = (yield* start("m-1"))?.run ?? "";
        const why = "Waiting on the refunds API.";
        const held = yield* actAs(manager, { kind: "hold", run }, "m-h1", {
          why,
          evidence: ["post-3"],
        });
        expect(held?.state).toBe("applied");
        const entry = yield* newest(human, project);
        expect(held?.revision).toBeDefined();
        expect(entry?.receipt?.revision).toEqual(held?.revision);
        const holds = Arr.filter(yield* trailOf(world.state, run), (line) =>
          Str.startsWith("hold")(line.operation),
        );
        expect(Arr.map(holds, (line) => line.reason)).toEqual([why]);
        yield* actAs(manager, { kind: "hold", run }, "m-h1");
        expect(yield* newest(human, project)).toEqual(entry);
      }),
    ["attended.workflow.ts"],
  ));

test("an undo told to a paused Manager waits in its inbox and reaches it when it is resumed", () =>
  proves(
    "collie-manager-undo-paused-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, project, terminal, start } = yield* managed(world, core);
        yield* start("m-1");
        const entry = (yield* newest(human, project))?.id ?? "";
        yield* actAs(human, { kind: "manager_set", project, paused: true }, "s-1");
        expect((yield* actAs(human, { kind: "manager_undo", project, entry }, "u-1"))?.state).toBe(
          "applied",
        );
        expect(Arr.some(yield* sendsTo(core, terminal), Str.includes(entry))).toBe(false);
        yield* actAs(human, { kind: "manager_set", project, paused: false }, "s-2");
        yield* until(
          () => sendsTo(core, terminal),
          (sent) => Arr.some(sent, Str.includes(entry)),
        );
      }),
    ["attended.workflow.ts"],
  ));

test("a Manager's follow-up through its own door is logged with the Run it started, and a start that found the Run already following its merge request offers no Stop", () =>
  proves(
    "collie-manager-log-doors-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs
          .writeFileString(`${world.config}/config.json`, `{"review": {"follow_through": true}}\n`)
          .pipe(Effect.orDie);
        const bin = yield* FakeBin.make(`${world.home}/bin`);
        const gitlab = yield* forgeOnPath(bin, "gitlab", {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "me",
          mrs: [
            {
              project: "gitlab.example.com/mk/project",
              iid: "7",
              state: "open",
              author: "ann",
              head: "1234567890abcdef1234567890abcdef12345678",
            },
          ],
        });
        const COLLIE_FORGE_API = yield* serveForges(gitlab);
        yield* bin.restore();
        const { client, human, manager, project, task } = yield* managed(world, core, {
          PATH: `${bin.dir}:${Bun.env.PATH}`,
          COLLIE_FORGE_API,
        });

        const said = (yield* human.start({
          project: world.project,
          id: "followed",
          request: "s-1",
          input: { text: "refunds" },
          task,
        })).runId;
        yield* until(
          () => client.run({ runId: said }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
        const followed = yield* manager.followUp({ runId: said, text: "again", request: "m-f1" });
        const entry = yield* newest(human, project);
        expect(entry).toMatchObject({
          act: { kind: "followup", run: said },
          run: followed.runId,
          undo: { label: "Stop the Run", action: { kind: "stop", run: followed.runId } },
        });

        const target = "https://gitlab.example.com/mk/project/-/merge_requests/7";
        const first = yield* human.start({
          project: world.project,
          id: "follows-mr",
          request: "s-2",
          input: { target, proves: "main" },
          task,
        });
        const again = yield* actAs(
          manager,
          {
            kind: "start",
            workflow: "follows-mr",
            workspace: world.project,
            task,
            inputs: { target, proves: "feature" },
          },
          "m-s1",
        );
        expect(again?.note).toContain(`${first.runId} already follows`);
        const joined = yield* newest(human, project);
        expect(joined?.run).toBe(first.runId);
        expect(joined?.undo).toBeUndefined();
      }),
    ["followed.workflow.ts", "follows-mr.workflow.ts"],
  ));

test("an undo reverses only the state the Manager left: a hold, a stop, a Schedule's pause and an unstar the human changed again since stand", () =>
  proves(
    "collie-manager-undo-since-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, human, manager, project, start } = yield* managed(world, core);
        const undo = (entry: string | undefined, request: string) =>
          actAs(human, { kind: "manager_undo", project, entry: entry ?? "" }, request);
        const run = (yield* start("m-1"))?.run ?? "";

        yield* actAs(manager, { kind: "hold", run }, "m-h1");
        const held = yield* newest(human, project);
        yield* actAs(human, { kind: "release", run }, "h-r1");
        yield* actAs(human, { kind: "hold", run }, "h-h1");
        expect((yield* undo(held?.id, "u-1"))?.state).toBe("failed");
        expect((yield* client.run({ runId: run }).pipe(Effect.orDie))?.controls ?? []).toContain(
          "hold",
        );
        yield* actAs(human, { kind: "release", run }, "h-r2");

        yield* actAs(manager, { kind: "stop", run }, "m-st1");
        const stopped = yield* newest(human, project);
        expect(stopped?.undo?.label).toBe("Resume it");
        yield* actAs(human, { kind: "resume", run }, "h-re1");
        yield* actAs(human, { kind: "stop", run }, "h-st1");
        expect((yield* undo(stopped?.id, "u-2"))?.state).toBe("failed");

        const daily: Action = {
          kind: "schedule_add",
          name: "daily",
          cron: "0 7 * * *",
          start: { workflow: "attended", workspace: world.project, inputs: { work: "refunds" } },
        };
        expect((yield* proposeAs(human, daily, "h-a1")).ok).toBe(true);
        expect(
          (yield* proposeAs(manager, { kind: "schedule_pause", name: "daily" }, "m-p1")).ok,
        ).toBe(true);
        const paused = yield* newest(human, project);
        expect(paused?.undo?.label).toBe("Resume the Schedule");
        yield* proposeAs(human, { kind: "schedule_resume", name: "daily" }, "h-re2");
        yield* proposeAs(human, { kind: "schedule_pause", name: "daily" }, "h-p1");
        expect((yield* undo(paused?.id, "u-3"))?.state).toBe("failed");

        yield* actAs(human, { kind: "project_star", project }, "h-s1");
        yield* actAs(manager, { kind: "project_unstar", project }, "m-u1");
        const unstarred = yield* newest(human, project);
        expect(unstarred?.undo?.label).toBe("Star it again");
        yield* actAs(human, { kind: "project_star", project }, "h-s2");
        yield* actAs(human, { kind: "project_unstar", project }, "h-u2");
        expect((yield* undo(unstarred?.id, "u-4"))?.state).toBe("failed");
      }),
    ["attended.workflow.ts"],
  ));

test("a start the human asked under the same request offers no Stop, a direct start keeps its inputs, a direct resume that took up no work is logged as failed, and a finished Run's Stop is refused before it closes anything", () =>
  proves(
    "collie-manager-log-direct-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { client, human, manager, project, task, start } = yield* managed(world, core);
        const same = (yield* human.start({
          project: world.project,
          id: "attended",
          request: "same:0",
          input: { work: "refunds" },
          task,
        })).runId;
        expect((yield* start("same"))?.run).toBe(same);
        const joined = yield* newest(human, project);
        expect(joined?.run).toBe(same);
        expect(joined?.undo).toBeUndefined();

        const dir = `${world.home}/steps`;
        yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
        yield* fs.writeFileString(`${dir}/open`, "").pipe(Effect.orDie);
        const direct = yield* manager.start({
          project: world.project,
          id: "held-step",
          request: "m-d1",
          input: { dir },
          task,
        });
        const started = yield* newest(human, project);
        expect(started?.act).toMatchObject({
          kind: "start",
          workflow: "held-step",
          inputs: { dir },
        });
        yield* until(
          () => client.run({ runId: direct.runId }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
        const resumed = yield* manager.resume({ runId: direct.runId, request: "m-r1" });
        expect(resumed.applied).toBe(false);
        expect(yield* newest(human, project)).toMatchObject({
          receipt: { request: "m-r1", state: "failed", note: resumed.detail },
        });

        expect(
          (yield* actAs(human, { kind: "manager_undo", project, entry: started?.id ?? "" }, "u-1"))
            ?.state,
        ).toBe("failed");
        expect(
          Arr.filter(yield* trailOf(world.state, direct.runId), (line) =>
            Str.startsWith("stop")(line.operation),
          ),
        ).toEqual([]);
      }),
    ["attended.workflow.ts", "held-step.workflow.ts"],
  ));

test("a request asked again is answered from its entry without acting again, and one reused for another act is refused before it acts", () =>
  proves(
    "collie-manager-log-reuse-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project } = yield* managed(world, core);
        const drawn = yield* projectsDrawn(world);
        const first = yield* actAs(manager, { kind: "project_star", project }, "m-s");
        expect(first?.state).toBe("applied");
        yield* actAs(human, { kind: "project_unstar", project }, "h-u1");
        yield* drawn((one) => one?.starred === false, project);
        const again = yield* actAs(manager, { kind: "project_star", project }, "m-s");
        expect(again).toMatchObject({ state: "applied", note: first?.note });
        const reused = yield* actAs(manager, { kind: "project_unstar", project }, "m-s");
        expect(reused?.state).toBe("skipped");
        expect(reused?.note).toContain("m-s:0");
        const books =
          (yield* actAs(human, { kind: "project_create", name: "Books" }, "p-2"))?.project ?? "";
        yield* drawn((one) => one !== undefined, books);
        expect((yield* drawn(() => true, project))?.starred).toBe(false);
        expect((yield* logOf(human, project)).count).toBe(1);
      }),
    ["attended.workflow.ts"],
  ));

test("a Manager's why is the reason on the Run's audit for an answer, and for a hold that gives a reason of its own", () =>
  proves(
    "collie-manager-why-audit-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, human, manager, task } = yield* managed(world, core);
        const why = "The refunds API is unstable.";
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
        yield* actAs(manager, { kind: "hold", run: asked, reason: "hold for build" }, "m-h", {
          why,
        });
        yield* actAs(
          manager,
          { kind: "answer", run: asked, choiceId: "q1", answer: "yes" },
          "m-a",
          {
            why,
          },
        );
        const trail = yield* trailOf(world.state, asked);
        const reasons = (operation: string) =>
          Arr.map(
            Arr.filter(trail, (line) => line.operation === operation),
            (line) => line.reason,
          );
        expect(reasons("hold")).toEqual([why]);
        expect(reasons("answer")).toEqual([why]);
      }),
    ["asks.workflow.ts"],
  ));

test("a write to nothing but a Manager log wakes the board", () =>
  runEffect(
    Effect.gen(function* () {
      const layer = managerLogLayer.pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const woke = yield* boardTableWrites.pipe(
          Stream.drop(1),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const writing = Effect.forEach(Arr.range(1, 50), (n) =>
          Effect.andThen(
            Effect.sleep("20 millis"),
            logPut("p", `r-${n}`, { at: "2026-12-14T00:00:00.000Z", kind: "acted", evidence: [] }),
          ),
        );
        const first = yield* Effect.raceFirst(
          Effect.as(Fiber.join(woke), "woke"),
          Effect.as(writing, "never woke"),
        );
        expect(first).toBe("woke");
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  ));

test("a Task filed twice in one request is filed back once, from its last filing to the Project it was in before", () =>
  proves(
    "collie-manager-undo-twice-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const made = (name: string, request: string) =>
          Effect.map(actAs(human, { kind: "project_create", name }, request), (done) => ({
            installation,
            id: done?.project ?? "",
          }));
        const books = yield* made("Books", "p-2");
        const games = yield* made("Games", "p-3");
        const filed = yield* actAs(
          manager,
          {
            kind: "task_file",
            filings: [
              { task, project: books },
              { task, project: games },
            ],
          },
          "m-f1",
        );
        expect(filed?.note).toBe("2 filed");
        const entry = yield* newest(human, project);
        expect(
          (yield* actAs(human, { kind: "manager_undo", project, entry: entry?.id ?? "" }, "u-1"))
            ?.state,
        ).toBe("applied");
        const back = yield* actAs(
          human,
          { kind: "task_file", filings: [{ task, project: { installation, id: project } }] },
          "h-f1",
        );
        expect(back?.filed?.[0]?.result).toBe("already");
      }),
    ["attended.workflow.ts"],
  ));
