import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { stopHost, until } from "./support/host";
import { runEffect } from "./support/effect";
import { twoMachines } from "./support/peers";
import { frontDoor, socketOf } from "../src/host";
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
