import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { Action } from "../src/actions";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { until } from "./support/host";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";
import { hostEnvOf, projectsDrawn, sendsTo } from "./manager.test-utils";
import { acted, created, shop } from "./shared-branches.test-utils";

type Voice = Parameters<Effect.Success<ReturnType<typeof frontDoor>>["declare"]>[0];

const doorAs = (world: World, voice: Voice) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    yield* door.declare(voice);
    return door;
  });

type Door = Effect.Success<ReturnType<typeof doorAs>>;

const actAs = (door: Door, action: Action, request: string) =>
  door.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]));

const managerVoice = (installation: string, project: string) =>
  ({
    frontDoor: "agent",
    project: { installation, id: project },
  }) satisfies Voice;

test("a Manager widening merge_shared from ask to own without the human's words is refused, narrowing is accepted, and CLI --grant merge_shared=ask updates it", () =>
  proves(
    "collie-manager-merge-grant-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Checkout" }, "p-1"))?.project ?? "";
        const projectWhen = yield* projectsDrawn(world);
        const initial = yield* projectWhen((one) => one?.grants !== undefined, project);
        expect(initial?.grants?.merge_shared).toBe("own");
        const terminal = `collie-manager-${project}`;
        core.reportedOnly([terminal]);
        yield* actAs(human, { kind: "manager_open", project }, "open-1");
        yield* core.report(terminal, "idle");
        const opened = yield* projectWhen((one) => one?.manager?.grants !== undefined, project);
        expect(opened?.manager?.grants?.merge_shared).toBe("own");

        const manager = yield* doorAs(world, managerVoice(installation, project));
        const narrowed = yield* actAs(
          manager,
          { kind: "manager_set", project, grants: { merge_shared: "ask" } },
          "m-narrow",
        );
        expect(narrowed?.state).toBe("applied");
        expect(narrowed?.grants?.merge_shared).toBe("ask");

        const widened = yield* actAs(
          manager,
          { kind: "manager_set", project, grants: { merge_shared: "own" } },
          "m-widen",
        );
        expect(widened?.state).toBe("failed");
        expect(widened?.note).toContain("human");

        const humanWidened = yield* actAs(
          human,
          { kind: "manager_set", project, grants: { merge_shared: "own" } },
          "h-widen",
        );
        expect(humanWidened?.state).toBe("applied");
        expect(humanWidened?.grants?.merge_shared).toBe("own");

        const cliNarrowed = yield* collie(
          world,
          ["project", "manager", project, "--grant", "merge_shared=ask"],
          hostEnv,
        );
        expect(cliNarrowed.envelope.ok).toBe(true);
        expect(cliNarrowed.envelope.data).toMatchObject({
          project,
          grants: { merge_shared: "ask" },
        });

        const afterCli = yield* projectWhen(
          (one) => one?.manager?.grants?.merge_shared === "ask",
          project,
        );
        expect(afterCli?.manager?.grants?.merge_shared).toBe("ask");
      }),
    [],
  ));

test("the Manager's rotation seed lists each of its Project's shared branches and merge_shared's current value", () =>
  proves(
    "collie-manager-merge-seed-",
    (world, core) =>
      Effect.gen(function* () {
        yield* shop(world);
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project = yield* created(human, "Shop", "github.com/cego/shop");
        expect(
          (yield* acted(
            human,
            { kind: "project_shared_branch", project, name: "Checkout v2" },
            "sb-1",
          ))?.state,
        ).toBe("applied");
        expect(
          (yield* acted(human, { kind: "project_shared_branch", project, name: "Search" }, "sb-2"))
            ?.state,
        ).toBe("applied");
        expect(
          (yield* actAs(
            human,
            { kind: "manager_set", project, grants: { merge_shared: "ask" } },
            "g-1",
          ))?.state,
        ).toBe("applied");

        const terminal = `collie-manager-${project}`;
        core.reportedOnly([terminal]);
        yield* actAs(human, { kind: "manager_open", project }, "open-1");
        yield* core.report(terminal, "idle");
        yield* actAs(human, { kind: "manager_rotate", project }, "rot-1");

        const [seed] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => Arr.some(sent, Str.includes("rotated (asked)")),
        );
        expect(seed).toContain("merge_shared: ask");
        expect(seed).toContain("Checkout v2");
        expect(seed).toContain("feature/checkout-v2");
        expect(seed).toContain("Search");
        expect(seed).toContain("feature/search");
      }),
    [],
  ));
