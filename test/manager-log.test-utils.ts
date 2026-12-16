import { Effect, FileSystem, Schema } from "effect";
import type { Action } from "../src/actions";
import { readAudit } from "../src/audit";
import { runDir } from "../src/engine";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import type { FakeHc } from "./support/fake-hc";
import { hostRecords } from "./support/records";
import type { World } from "./support/world";
import { hostEnvOf } from "./manager.test-utils";

type Voice = Parameters<Effect.Success<ReturnType<typeof frontDoor>>["declare"]>[0];

export const doorAs = (world: World, voice: Voice) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    yield* door.declare(voice);
    return door;
  });

export type Door = Effect.Success<ReturnType<typeof doorAs>>;

export const actAs = (
  door: Door,
  action: Action,
  request: string,
  reasons: { readonly why?: string; readonly evidence?: ReadonlyArray<string> } = {},
) => door.act({ actions: [action], request, ...reasons }).pipe(Effect.map((done) => done[0]));

export const managed = (world: World, core: FakeHc, env: Record<string, string> = {}) =>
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

export const trailOf = (state: string, runId: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    hostRecords(
      state,
      readAudit(runDir(state, runId)).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
    ),
  );

export const proposeAs = (door: Door, action: Action, request: string) =>
  door.propose({ herd: "payments", interpretation: action.kind, actions: [action], request });

export const newest = (door: Door, project: string) =>
  Effect.map(logOf(door, project), (page) => page.entries[0]);

export const logOf = (door: Door, project: string, before?: string) =>
  door
    .manager(before === undefined ? { project } : { project, before })
    .pipe(Effect.map((report) => report.log ?? { entries: [], count: 0 }));

export const Page = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ id: Schema.String })),
  count: Schema.Finite,
  next: Schema.optionalKey(Schema.String),
});
export const decodePage = Schema.decodeUnknownEffect(Page);
