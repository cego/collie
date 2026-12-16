import * as Arr from "effect/Array";
import { toolNamed } from "../src/tools";
import { collie } from "./support/world";
import { expect, test } from "bun:test";
import * as SqlClient from "effect/sql/SqlClient";
import { Store } from "../src/store";
import { parseJson, stringifyJson } from "../src/json";
import { Effect, Option, Stream, FileSystem, Schema } from "effect";
import { connect } from "../src/host";
import { RunRecords } from "../src/run-records";
import { sectionOf } from "../src/board-model";
import { MODULES, hosted, settledRun } from "./support/hosted";
import { recordsAt, hostRecords } from "./support/records";
import { stopHost, until } from "./support/host";

const modules = [...MODULES, "leaves.workflow.ts", "selected.workflow.ts"];
const countOf = (state: string, id: string) =>
  hostRecords(
    state,
    RunRecords.use((records) => records.fact(id, "open-findings")),
  );
const cardOf = (state: string, run: string) =>
  Effect.gen(function* () {
    const client = yield* connect(state);
    const first = Option.getOrThrow(yield* client.board().pipe(Stream.runHead));
    return first._tag === "Snapshot"
      ? Option.getOrUndefined(Arr.findFirst(first.tasks, (card) => card.run === run))
      : undefined;
  });

test("dismissing the last observation clears the hold and reopening restores the recorded dispute", () =>
  hosted(
    "hw-findings-",
    ({ world }) =>
      Effect.gen(function* () {
        const { id: runId } = yield* settledRun(world, "leaves");
        const client = yield* connect(world.state);
        yield* client.declare({ frontDoor: "board" });
        const findings = () => client.runFindings({ runId });
        const first = {
          runId,
          id: `${runId}-F1`,
          status: "dismissed" as const,
          reason: "covered",
          request: "dismiss",
        };
        expect(yield* findings()).toMatchObject([
          { id: first.id, status: "disputed", note: "still disputed", head: "abcd" },
          { id: "stamped", status: "open" },
          { id: "done", status: "fixed" },
        ]);
        expect(yield* countOf(world.state, runId)).toBe("2");
        const waiting = yield* until(
          () => cardOf(world.state, runId),
          (card) => card?.state === "done",
        );
        expect(sectionOf(waiting!)).toBe("waiting");
        expect(waiting?.offers).toMatchObject([{ id: "choose", run: runId, selects: "many" }]);
        expect(
          yield* client.setFinding({ ...first, reason: "  " }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostRefused" });
        expect(yield* client.setFinding(first)).toMatchObject({
          by: "human:dismiss",
          reason: "covered",
        });
        yield* client.setFinding({ ...first, id: "stamped", request: "last" });
        expect(yield* countOf(world.state, runId)).toBe("0");
        yield* until(
          () => cardOf(world.state, runId),
          (card) => card?.landed === true,
        );
        yield* client.setFinding({ ...first, status: "open", reason: null, request: "restore" });
        expect((yield* findings())[0]).toMatchObject({
          status: "disputed",
          head: "abcd",
          note: "still disputed",
        });
        expect(yield* countOf(world.state, runId)).toBe("1");
        yield* until(
          () => cardOf(world.state, runId),
          (card) => card?.landed === false,
        );
      }).pipe(Effect.orDie),
    modules,
  ));

test("selection binds the source, survives a lost reply and allows only one taker", () =>
  hosted(
    "hw-take-",
    ({ world }) =>
      Effect.gen(function* () {
        const { id: runId, dir } = yield* settledRun(world, "leaves");
        const client = yield* connect(world.state);
        yield* client.declare({ frontDoor: "board" });
        const first = `${runId}-F1`;
        const take = { runId, offer: "choose", request: "take", input: { findings: [first] } };
        for (const findings of [
          [],
          [first, first],
          [""],
          ["foreign"],
          ["done"],
          [first, 1],
          null,
        ]) {
          expect(
            yield* client.invoke({ ...take, input: { findings } }).pipe(Effect.flip),
          ).toMatchObject({ _tag: "HostRefused" });
        }
        expect(
          yield* client
            .invoke({ ...take, input: { ...take.input, plan: "other" } })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostRefused" });
        expect(yield* countOf(world.state, runId)).toBe("2");
        const child = yield* client.invoke(take);
        expect((yield* client.run({ runId: child.runId }))?.input).toEqual({
          plan: dir,
          findings: [first],
        });
        expect(yield* client.invoke(take)).toMatchObject({ runId: child.runId, fresh: false });
        for (const changed of [
          { head: "new" },
          { input: { findings: ["stamped"] } },
          { runId: "elsewhere" },
          { offer: "other" },
        ]) {
          expect(yield* client.invoke({ ...take, ...changed }).pipe(Effect.flip)).toMatchObject({
            _tag: "RequestConflict",
          });
        }
        const competing = yield* Effect.forEach(
          ["a", "b"],
          (request) =>
            client
              .invoke({ ...take, request, input: { findings: ["stamped"] } })
              .pipe(Effect.result),
          { concurrency: "unbounded" },
        );
        expect(Arr.filter(competing, (one) => one._tag === "Success")).toHaveLength(1);
        expect(yield* countOf(world.state, runId)).toBe("0");
        expect((yield* client.runFindings({ runId }))[0]).toMatchObject({
          status: "taken",
          disposition: { offer: "choose", run: child.runId, by: "human:take" },
        });
        expect(
          yield* client
            .start({
              project: world.project,
              id: "selected",
              input: { plan: dir },
              request: "another",
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostRefused" });
      }).pipe(Effect.orDie),
    modules,
  ));
test("CLI, chat and board use the same findings and accept only explicit ID lists", () =>
  hosted(
    "hw-doors-",
    ({ world, env }) =>
      Effect.gen(function* () {
        const { id: run } = yield* settledRun(world, "leaves");
        const client = yield* connect(world.state);
        yield* client.declare({ frontDoor: "board" });
        const id = `${run}-F1`;
        const typed = yield* collie(world, ["run", "finding", run, id, "--dismiss", "by design"]);
        expect(typed.envelope).toMatchObject({
          ok: true,
          data: { finding: { id, status: "dismissed", reason: "by design" } },
        });
        expect(yield* toolNamed("collie_run")!.call(env, { run })).toContain(`${id} dismissed`);
        expect(
          yield* toolNamed("collie_do")!.call(env, {
            actions: [{ kind: "set_finding", run, id, status: "open" }],
          }),
        ).toContain("set_finding: applied");
        const offer = {
          kind: "take_offer",
          run,
          offer: "choose",
          inputs: { findings: '["stamped"]' },
        };
        expect(yield* toolNamed("collie_do")!.call(env, { actions: [offer] })).toContain(
          "take_offer: applied",
        );
        expect(
          (yield* collie(world, [
            "run",
            "action",
            run,
            "choose",
            "--input",
            'findings=["stamped"]',
          ])).envelope.ok,
        ).toBe(false);
        yield* client.act({
          actions: [{ ...offer, inputs: { findings: `["${id}"]` } }],
          request: "board-take",
        });
        expect((yield* collie(world, ["run", "findings", run])).envelope).toMatchObject({
          ok: true,
          data: {
            findings: [
              { id, status: "taken" },
              { id: "stamped", status: "taken" },
              { id: "done", status: "fixed" },
            ],
          },
        });
      }).pipe(Effect.orDie),
    modules,
  ));
test("restart materializes a legacy zero and a retry repairs a missing take or stale count", () =>
  hosted(
    "hw-repair-",
    ({ world }) =>
      Effect.gen(function* () {
        const { id: runId, dir } = yield* settledRun(world, "leaves");
        const empty = yield* settledRun(world, "hello");
        const client = yield* connect(world.state);
        yield* client.declare({ frontDoor: "board" });
        yield* client.setFinding({
          runId,
          id: "stamped",
          status: "dismissed",
          reason: "not now",
          request: "dismiss",
        });
        const start = {
          project: world.project,
          id: "selected",
          request: "direct",
          input: { plan: dir, findings: [] },
        };
        const child = yield* client.start(start);
        expect((yield* client.run({ runId: child.runId }))?.input).toMatchObject({
          findings: [`${runId}-F1`],
        });
        expect(
          yield* client
            .invoke({
              runId,
              request: start.request,
              offer: "choose",
              input: { findings: ["stamped"] },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "RequestConflict" });
        const snapshot = () =>
          hostRecords(
            world.state,
            RunRecords.use((records) => records.fact(runId, "finding-dispositions")),
          );
        const original = yield* snapshot();
        yield* stopHost(world.state);
        yield* RunRecords.use((records) =>
          Effect.all([
            records.put(empty.id, "open-findings", null),
            records.put(runId, "open-findings", "1"),
            records.put(
              runId,
              "finding-dispositions",
              '[{"id":"stamped","status":"dismissed","reason":"not now","at":"then","by":"human"}]',
            ),
          ]),
        ).pipe(Effect.provide(recordsAt(world.state)));
        const again = yield* connect(world.state);
        yield* again.declare({ frontDoor: "board" });
        expect(yield* countOf(world.state, empty.id)).toBe("0");
        expect(yield* again.start(start)).toMatchObject({ runId: child.runId, fresh: false });
        expect(yield* countOf(world.state, runId)).toBe("0");
        const repaired = yield* snapshot();
        expect(repaired).toContain(child.runId);
        expect(original).toContain(child.runId);
        yield* stopHost(world.state);
        yield* RunRecords.use((records) => records.put(runId, "open-findings", "1")).pipe(
          Effect.provide(recordsAt(world.state)),
        );
        const last = yield* connect(world.state);
        yield* last.declare({ frontDoor: "board" });
        expect(yield* last.start(start)).toMatchObject({ runId: child.runId, fresh: false });
        expect(yield* countOf(world.state, runId)).toBe("0");
        expect(yield* snapshot()).toBe(repaired);
      }).pipe(Effect.orDie),
    modules,
  ));

test("an older invocation is proved by its source audit, ordered attachments and the child it owns", () =>
  hosted(
    "hw-old-take-",
    ({ world }) =>
      Effect.gen(function* () {
        const { id: runId } = yield* settledRun(world, "leaves");
        const client = yield* connect(world.state);
        yield* client.declare({ frontDoor: "board" });
        const fs = yield* FileSystem.FileSystem;
        const attachments = [`${world.home}/one.md`, `${world.home}/two.md`];
        for (const path of attachments) {
          yield* fs.writeFileString(path, "source");
        }
        const take = {
          runId,
          offer: "choose",
          request: "previous",
          input: { findings: ["stamped", `${runId}-F1`] },
          attachments,
        };
        const child = yield* client.invoke(take);
        expect(
          yield* client
            .invoke({ ...take, attachments: Arr.reverse(attachments) })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "RequestConflict" });
        yield* stopHost(world.state);
        yield* Store.use((store) =>
          Effect.gen(function* () {
            const row = yield* store.run(child.runId);
            const placing = parseJson(Schema.Record(Schema.String, Schema.Json), row!.placing!);
            const { invoked: _, selection: __, ...old } = placing;
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE collie_runs SET placing = ${stringifyJson(old)} WHERE run = ${child.runId}`;
            expect((yield* store.run(child.runId))?.placing).toBe(stringifyJson(old));
          }),
        ).pipe(Effect.provide(recordsAt(world.state)));
        const again = yield* connect(world.state);
        yield* again.declare({ frontDoor: "board" });
        expect(yield* again.invoke(take)).toMatchObject({ runId: child.runId, fresh: false });
        expect(
          yield* again.invoke({ ...take, attachments: Arr.reverse(attachments) }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "RequestConflict" });
        expect(
          yield* again.invoke({ ...take, input: { findings: ["stamped"] } }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "RequestConflict" });
      }).pipe(Effect.orDie),
    modules,
  ));
