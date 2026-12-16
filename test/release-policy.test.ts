import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { Action } from "../src/actions";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { collie, collieAtTerminal, proves } from "./support/world";
import type { World } from "./support/world";
import { hostEnvOf, projectsDrawn } from "./manager.test-utils";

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

test("setting release=automatic is human-only, agents may set manual, absent reads manual on ProjectView, and CLI --set release reaches manager_set", () =>
  proves(
    "collie-release-policy-set-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Collie" }, "p-1"))?.project ?? "";
        const waitProject = yield* projectsDrawn(world);

        const initial = yield* waitProject((one) => one !== undefined, project);
        expect(initial?.release).toBe("manual");

        const agent = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation, id: project },
        });
        const refused = yield* actAs(
          agent,
          { kind: "manager_set", project, release: "automatic" },
          "a-1",
        );
        expect(refused?.state).toBe("failed");
        expect(refused?.note).toContain("human");

        const setAuto = yield* actAs(
          human,
          { kind: "manager_set", project, release: "automatic" },
          "h-1",
        );
        expect(setAuto?.state).toBe("applied");

        const becameAuto = yield* waitProject((one) => one?.release === "automatic", project);
        expect(becameAuto?.release).toBe("automatic");

        const agentManual = yield* actAs(
          agent,
          { kind: "manager_set", project, release: "manual" },
          "a-2",
        );
        expect(agentManual?.state).toBe("applied");

        const backManual = yield* waitProject((one) => one?.release === "manual", project);
        expect(backManual?.release).toBe("manual");

        const cliAuto = yield* collieAtTerminal(world, [
          "project",
          "manager",
          project,
          "--set",
          "release=automatic",
        ]);
        expect(cliAuto.exit).toBe(0);

        const cliSetAuto = yield* waitProject((one) => one?.release === "automatic", project);
        expect(cliSetAuto?.release).toBe("automatic");

        const cliAgentRefused = yield* collie(world, [
          "project",
          "manager",
          project,
          "--set",
          "release=automatic",
        ]);
        expect(cliAgentRefused.exit).not.toBe(0);
        expect(cliAgentRefused.envelope.ok).toBe(false);
        expect(
          cliAgentRefused.envelope.ok ? "" : (cliAgentRefused.envelope.error?.message ?? ""),
        ).toContain("human");

        const cliAgentManual = yield* collie(world, [
          "project",
          "manager",
          project,
          "--set",
          "release=manual",
        ]);
        expect(cliAgentManual.exit).toBe(0);

        const cliBackManual = yield* waitProject((one) => one?.release === "manual", project);
        expect(cliBackManual?.release).toBe("manual");
      }),
    [],
  ));
