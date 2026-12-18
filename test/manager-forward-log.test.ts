import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Path, Schema } from "effect";
import { stopHost, until } from "./support/host";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { twoMachines } from "./support/peers";
import { frontDoor, socketOf } from "../src/host";
import { offerLogEntry } from "../src/manager-forward";
import { act } from "./manager.test-utils";
import { installationOf, linked, logOf, taskIn } from "./manager-forward.test-utils";

test("an act logged while its Project's Machine is away reaches that Machine's log once the link is back, and its request is not taken again for another act meanwhile", () =>
  runEffect(
    twoMachines(
      "collie-fwd-log-down-",
      (first, second) =>
        Effect.gen(function* () {
          const there = yield* linked(first, second);
          const here = yield* installationOf(first);
          const project =
            (yield* act(second.world, { kind: "project_create", name: "Payments" }, "p-1"))
              ?.project ?? "";
          const task = yield* taskIn(first, { installation: there, id: project }, "1");
          yield* stopHost(second.world.state);
          const manager = yield* frontDoor(socketOf(first.world.state));
          yield* manager.declare({
            frontDoor: "agent",
            project: { installation: there, id: project },
          });
          const decided = yield* manager.act({
            actions: [{ kind: "task_decision", task, text: "Refunds wait for the API." }],
            request: "m-1",
          });
          expect(decided[0]?.state).toBe("applied");
          const reused = yield* manager.act({
            actions: [{ kind: "task_decision", task, text: "Refunds go ahead." }],
            request: "m-1",
          });
          expect(reused[0]?.state).toBe("skipped");
          yield* until(
            () => logOf(first),
            (log) => Str.includes("second did not take m-1:0")(log),
          );
          yield* second.cli(["machine", "list"]);
          const owner = yield* frontDoor(socketOf(second.world.state));
          const report = yield* until(
            () => owner.manager({ project }),
            (said) => (said.log?.count ?? 0) === 1,
          );
          expect(report.log?.entries[0]).toMatchObject({
            act: { kind: "task_decision", task, text: "Refunds wait for the API." },
            ran: here,
          });
        }),
      ["asks.workflow.ts"],
    ),
  ));

test("offerLogEntry sorts outbox filenames in numeric sequence order past item 9", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rig = yield* Rig.make();
      yield* Effect.addFinalizer(() => Effect.ignore(rig.close()));

      const env = rig.pluginEnv();
      const target = { installation: "unpaired-peer", id: "project-pay" };
      const sameTimestamp = "2026-12-18T10:00:00.000Z";
      const expected: Array<string> = [];
      for (let i = 1; i <= 12; i += 1) {
        const request = `req-${i}`;
        expected.push(request);
        yield* offerLogEntry(env, "here-install", target, request, {
          at: sameTimestamp,
          kind: "acted",
          act: { kind: "task_decision", task: "task-1", text: `note ${i}` },
          evidence: [],
          ran: "here-install",
        });
      }

      const dir = path.join(env.stateDir, "forward-log", target.installation);
      const names = Arr.sort(
        Arr.filter(
          yield* fs.readDirectory(dir),
          (name) => !Str.startsWith(".")(name) && Str.endsWith(".json")(name),
        ),
        Order.String,
      );
      const decodeRequest = Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ request: Schema.String })),
      );
      const ordered = yield* Effect.forEach(names, (name) =>
        fs.readFileString(path.join(dir, name)).pipe(
          Effect.flatMap(decodeRequest),
          Effect.map((one) => one.request),
        ),
      );

      expect(ordered).toEqual(expected);
    }),
  ));
