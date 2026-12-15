import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { frontDoor, socketOf } from "../src/host";
import { stopHost, until } from "./support/host";
import { collie, proves, save } from "./support/world";
import { runEffect } from "./support/effect";
import { listening, listenerPort, twoMachines } from "./support/peers";
import type { World } from "./support/world";
type Door = Effect.Success<ReturnType<typeof frontDoor>>;
// WARNING: one CLI call starts the host; every read and setup after it goes over its socket, so no process is spawned per step.
const hostOf = (world: World) =>
  Effect.andThen(collie(world, ["board"]), frontDoor(socketOf(world.state)));
const boardOf = (door: Door) =>
  door
    .boardFresh()
    .pipe(
      Effect.flatMap((first) =>
        first._tag === "Snapshot"
          ? Effect.succeed({ tasks: first.tasks, projects: first.projects ?? [] })
          : Effect.die(new Error("the host sent no board")),
      ),
    );
const made = (door: Door, action: Schema.Json, request: string) =>
  door.act({ actions: [action], request }).pipe(
    Effect.flatMap(([one]) =>
      one?.state === "applied"
        ? Effect.succeed(one)
        : Effect.die(new Error(`${request} was not applied: ${one?.note ?? "no answer"}`)),
    ),
    Effect.orDie,
  );
const projectOf = (door: Door, name: string) =>
  Effect.map(
    made(door, { kind: "project_create", name }, `project-${name}`),
    (one) => one.project ?? "",
  );
const taskOf = (door: Door, instruction: string, project?: string) =>
  Effect.map(
    made(
      door,
      project === undefined
        ? { kind: "create_task", instruction }
        : { kind: "create_task", instruction, project },
      `task-${instruction}`,
    ),
    (one) => one.task ?? "",
  );
const cardOf = (door: Door, id: string) =>
  Effect.map(boardOf(door), (board) =>
    Option.getOrNull(Arr.findFirst(board.tasks, (one) => one.id === id)),
  );
const projectIn = (door: Door, id: string) =>
  Effect.map(boardOf(door), (board) =>
    Option.getOrNull(Arr.findFirst(board.projects, (one) => one.id === id)),
  );
const file = (world: World, task: string, project: string | null, expected?: number) =>
  collie(world, [
    "task",
    "file",
    "--task",
    task,
    ...(project === null ? [] : ["--project", project]),
    ...(expected === undefined ? [] : ["--expected", String(expected)]),
  ]);
test("two Projects made here are two identities, and a Task filed into one is scoped to it", () =>
  proves(
    "collie-project-scope-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const payments = yield* projectOf(door, "Payments");
        const platform = yield* projectOf(door, "CEGO Platform");
        expect(payments).not.toBe(platform);
        const refunds = yield* taskOf(door, "Say a duplicate refunds notice twice", payments);
        const elsewhere = yield* taskOf(door, "Decide the payout window");
        const card = yield* cardOf(door, refunds);
        expect(card?.projectId?.id).toBe(payments);
        expect(card?.projectId?.installation).toBeString();
        expect((yield* cardOf(door, elsewhere))?.projectId).toBeNull();
        expect((yield* projectIn(door, payments))?.tasks).toBe(1);
        expect((yield* projectIn(door, platform))?.tasks).toBe(0);
      }),
    [],
  ));
test("starring a Project keeps it in its own section, and archiving it leaves its Tasks on the global board", () =>
  proves(
    "collie-project-archive-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const payments = yield* projectOf(door, "Payments");
        const platform = yield* projectOf(door, "CEGO Platform");
        const refunds = yield* taskOf(door, "Say a duplicate refunds notice twice", payments);
        expect((yield* collie(world, ["project", "star", "--project", platform])).envelope.ok).toBe(
          true,
        );
        expect((yield* projectIn(door, platform))?.starred).toBe(true);
        expect((yield* projectIn(door, payments))?.starred).toBe(false);
        expect(
          (yield* collie(world, ["project", "archive", "--project", payments])).envelope.ok,
        ).toBe(true);
        expect((yield* projectIn(door, payments))?.archived).toBe(true);
        // WARNING: archiving puts a Project away, never its work: the Task stays on the global board.
        expect((yield* cardOf(door, refunds))?.id).toBe(refunds);
        expect((yield* projectIn(door, payments))?.tasks).toBe(1);
        const refused = yield* file(world, yield* taskOf(door, "Move the payout window"), payments);
        expect(refused.envelope.ok).toBe(false);
        expect(
          (yield* collie(world, ["project", "restore", "--project", payments])).envelope.ok,
        ).toBe(true);
        expect((yield* projectIn(door, payments))?.archived).toBe(false);
      }),
    [],
  ));
test("a move names the membership it saw, and a stale one is refused with the membership that won", () =>
  proves(
    "collie-project-move-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const payments = yield* projectOf(door, "Payments");
        const platform = yield* projectOf(door, "CEGO Platform");
        const refunds = yield* taskOf(door, "Say a duplicate refunds notice twice", payments);
        expect((yield* cardOf(door, refunds))?.membershipSeq).toBe(0);
        const moved = yield* file(world, refunds, platform, 0);
        expect(moved.envelope).toMatchObject({ ok: true, data: { result: "filed" } });
        const card = yield* cardOf(door, refunds);
        expect(card?.projectId?.id).toBe(platform);
        expect(card?.membershipSeq).toBe(1);
        // WARNING: the second move was asked against the membership before the first, so it loses.
        const stale = yield* file(world, refunds, payments, 0);
        expect(stale.envelope.ok).toBe(false);
        expect(stale.envelope.error?.details).toMatchObject({
          result: "stale",
          membership: { project: { id: platform }, seq: 1 },
        });
        expect((yield* cardOf(door, refunds))?.projectId?.id).toBe(platform);
        expect((yield* file(world, refunds, payments, 1)).envelope.ok).toBe(true);
        expect((yield* cardOf(door, refunds))?.projectId?.id).toBe(payments);
      }),
    [],
  ));
test("following a Task is kept at its owner, and needs you counts the Task once however many questions it has", () =>
  proves(
    "collie-project-follow-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const payments = yield* projectOf(door, "Payments");
        const first = yield* collie(world, [
          "run",
          "start",
          "asks",
          "--input",
          "goal=refund twice",
        ]).pipe(
          Effect.map(({ envelope }) =>
            Option.getOrThrow(
              Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.String }))(envelope.data),
            ),
          ),
        );
        const task = yield* collie(world, ["run", "show", first.runId]).pipe(
          Effect.flatMap(({ envelope }) =>
            Schema.decodeUnknownEffect(
              Schema.Struct({ run: Schema.Struct({ task: Schema.String }) }),
            )(envelope.data),
          ),
          Effect.map(({ run }) => run.task),
          Effect.orDie,
        );
        yield* collie(world, ["task", "file", "--task", task, "--project", payments]);
        yield* collie(world, [
          "run",
          "start",
          "asks",
          "--input",
          "goal=refund twice",
          "--task",
          task,
        ]);
        const needs = (yield* projectIn(door, payments))?.needs;
        expect(needs).toBe(1);
        const followed = yield* collie(world, ["task", "follow", "--task", task]);
        expect(followed.envelope.ok).toBe(true);
        expect((yield* cardOf(door, task))?.following).toBe(true);
        yield* collie(world, ["task", "unfollow", "--task", task]);
        expect((yield* cardOf(door, task))?.following).toBeUndefined();
      }),
    ["asks.workflow.ts"],
  ));
test("a batch filing answers for every entry, and filing the same batch again changes nothing", () =>
  proves(
    "collie-project-batch-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const payments = yield* projectOf(door, "Payments");
        const mine = yield* taskOf(door, "Say a duplicate refunds notice twice");
        const here = Option.getOrThrow(
          Option.map(
            Arr.findFirst((yield* boardOf(door)).projects, (one) => one.id === payments),
            (one) => one.installation,
          ),
        );
        const at = { installation: here, id: payments };
        const entries = [
          { task: mine, project: at },
          { task: "task-elsewhere", installation: "another-installation", project: at },
          { task: "task-unknown", project: at },
        ];
        const [first] = yield* door.act({
          actions: [{ kind: "task_file", filings: entries }],
          request: "file-1",
        });
        expect(first?.state).toBe("applied");
        expect(Arr.map(first?.filed ?? [], (one) => one.result)).toEqual([
          "filed",
          "missing",
          "missing",
        ]);
        const [again] = yield* door.act({
          actions: [{ kind: "task_file", filings: entries }],
          request: "file-2",
        });
        expect(Arr.map(again?.filed ?? [], (one) => one.result)).toEqual([
          "already",
          "missing",
          "missing",
        ]);
        expect((yield* cardOf(door, mine))?.membershipSeq).toBe(1);
      }),
    [],
  ));
test("a filing replayed after a newer move leaves the newer move where it is", () =>
  proves(
    "collie-project-replay-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const payments = yield* projectOf(door, "Payments");
        const platform = yield* projectOf(door, "CEGO Platform");
        const mine = yield* taskOf(door, "Say a duplicate refunds notice twice");
        const projects = (yield* boardOf(door)).projects;
        const at = (id: string) => ({
          installation: Option.getOrThrow(
            Option.map(
              Arr.findFirst(projects, (one) => one.id === id),
              (one) => one.installation,
            ),
          ),
          id,
        });
        const asked = {
          actions: [
            { kind: "task_file" as const, filings: [{ task: mine, project: at(payments) }] },
          ],
          request: "file-1",
        };
        const [first] = yield* door.act(asked);
        expect(first?.filed?.[0]?.result).toBe("filed");
        const moved = yield* door.act({
          actions: [
            {
              kind: "task_file" as const,
              filings: [{ task: mine, project: at(platform), expected: 1 }],
            },
          ],
          request: "file-2",
        });
        expect(moved[0]?.filed?.[0]?.result).toBe("filed");
        const [replay] = yield* door.act(asked);
        expect(replay?.filed?.[0]?.result).toBe("filed");
        expect((yield* cardOf(door, mine))?.projectId?.id).toBe(platform);
      }),
    [],
  ));

test("a filing into a Project an older host never heard of is refused, and the Task is untouched", () =>
  proves(
    "collie-project-unknown-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const mine = yield* taskOf(door, "Say a duplicate refunds notice twice");
        const refused = yield* file(world, mine, "project-nothing");
        expect(refused.envelope.ok).toBe(false);
        yield* stopHost(world.state);
        expect((yield* cardOf(yield* hostOf(world), mine))?.projectId).toBeNull();
      }),
    [],
  ));

test("a Project another Machine owns takes a Task, and an absent or archived one leaves it alone", () =>
  runEffect(
    twoMachines(
      "collie-project-away-",
      (first, second) =>
        Effect.gen(function* () {
          yield* first.lists([second]);
          // WARNING: a command that reaches the far Machine is what pairs the two, and filing uses that route.
          expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const door = yield* frontDoor(socketOf(first.world.state));
          const far = yield* frontDoor(socketOf(second.world.state));
          const payments = yield* projectOf(far, "Payments");
          const owner = Option.getOrThrow(
            Option.map(
              Arr.findFirst((yield* boardOf(far)).projects, (one) => one.id === payments),
              (one) => one.installation,
            ),
          );
          const task = yield* taskOf(door, "Say a duplicate refunds notice twice");
          const away = yield* file(first.world, task, "inst-nowhere:project-payments");
          expect(away.envelope.error?.message).toContain("unavailable");
          expect((yield* cardOf(door, task))?.projectId).toBeNull();
          const filed = yield* file(first.world, task, `${owner}:${payments}`);
          expect(filed.envelope.data).toMatchObject({ result: "filed" });
          expect((yield* cardOf(door, task))?.projectId).toEqual({
            installation: owner,
            id: payments,
          });
          expect(
            (yield* collie(second.world, ["project", "archive", "--project", payments])).envelope
              .ok,
          ).toBe(true);
          const other = yield* taskOf(door, "Move the payout window");
          const archived = yield* file(first.world, other, `${owner}:${payments}`);
          expect(archived.envelope.error?.message).toContain("archived");
          expect((yield* cardOf(door, other))?.projectId).toBeNull();
        }),
      [],
    ),
  ));

test("a filing that could not reach its Project's owner is filed when the same request is sent again", () =>
  runEffect(
    twoMachines(
      "collie-project-again-",
      (first, second) =>
        Effect.gen(function* () {
          yield* first.lists([second]);
          expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const door = yield* frontDoor(socketOf(first.world.state));
          const far = yield* frontDoor(socketOf(second.world.state));
          const payments = yield* projectOf(far, "Payments");
          const owner = Option.getOrThrow(
            Option.map(
              Arr.findFirst((yield* boardOf(far)).projects, (one) => one.id === payments),
              (one) => one.installation,
            ),
          );
          const task = yield* taskOf(door, "Say a duplicate refunds notice twice");
          const port = yield* listenerPort(first, second);
          yield* stopHost(second.world.state);
          yield* until(
            () => listening(port),
            (open) => !open,
          );
          const asked = {
            actions: [
              {
                kind: "task_file" as const,
                filings: [{ task, project: { installation: owner, id: payments } }],
              },
            ],
            request: "file-away",
          };
          const [away] = yield* door.act(asked);
          expect(away?.filed?.[0]?.result).toBe("unavailable");
          expect((yield* cardOf(door, task))?.projectId).toBeNull();
          yield* second.cli(["machine", "list"]);
          yield* until(
            () => listening(port),
            (open) => open,
          );
          const [filed] = yield* door.act(asked);
          expect(filed?.filed?.[0]?.result).toBe("filed");
          expect((yield* cardOf(door, task))?.projectId).toEqual({
            installation: owner,
            id: payments,
          });
        }),
      [],
    ),
  ));

test("a filing retried past an unavailable Project leaves a Task a newer move took where it is", () =>
  runEffect(
    twoMachines(
      "collie-project-half-",
      (first, second) =>
        Effect.gen(function* () {
          yield* first.lists([second]);
          expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const door = yield* frontDoor(socketOf(first.world.state));
          const far = yield* frontDoor(socketOf(second.world.state));
          const payments = yield* projectOf(far, "Payments");
          const refunds = yield* projectOf(door, "Refunds");
          const platform = yield* projectOf(door, "CEGO Platform");
          const here = Option.getOrThrow(
            Option.map(
              Arr.findFirst((yield* boardOf(door)).projects, (one) => one.id === refunds),
              (one) => one.installation,
            ),
          );
          const away = Option.getOrThrow(
            Option.map(
              Arr.findFirst((yield* boardOf(far)).projects, (one) => one.id === payments),
              (one) => one.installation,
            ),
          );
          const mine = yield* taskOf(door, "Say a duplicate refunds notice twice");
          const other = yield* taskOf(door, "Move the payout window");
          const port = yield* listenerPort(first, second);
          yield* stopHost(second.world.state);
          yield* until(
            () => listening(port),
            (open) => !open,
          );
          const asked = {
            actions: [
              {
                kind: "task_file" as const,
                filings: [
                  { task: mine, project: { installation: here, id: refunds } },
                  { task: other, project: { installation: away, id: payments } },
                ],
              },
            ],
            request: "file-half",
          };
          const [half] = yield* door.act(asked);
          expect(Arr.map(half?.filed ?? [], (one) => one.result)).toEqual(["filed", "unavailable"]);
          const moved = yield* door.act({
            actions: [
              {
                kind: "task_file" as const,
                filings: [
                  { task: mine, project: { installation: here, id: platform }, expected: 1 },
                ],
              },
            ],
            request: "file-move",
          });
          expect(moved[0]?.filed?.[0]?.result).toBe("filed");
          yield* second.cli(["machine", "list"]);
          yield* until(
            () => listening(port),
            (open) => open,
          );
          const [again] = yield* door.act(asked);
          expect(Arr.map(again?.filed ?? [], (one) => one.result)).toEqual(["filed", "filed"]);
          expect((yield* cardOf(door, mine))?.projectId?.id).toBe(platform);
          expect((yield* cardOf(door, other))?.projectId?.id).toBe(payments);
        }),
      [],
    ),
  ));

test("a batch that files one Task twice answers each entry, and its retry files the entry that was away", () =>
  runEffect(
    twoMachines(
      "collie-project-twice-",
      (first, second) =>
        Effect.gen(function* () {
          yield* first.lists([second]);
          expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const door = yield* frontDoor(socketOf(first.world.state));
          const far = yield* frontDoor(socketOf(second.world.state));
          const payments = yield* projectOf(far, "Payments");
          const refunds = yield* projectOf(door, "Refunds");
          const here = Option.getOrThrow(
            Option.map(
              Arr.findFirst((yield* boardOf(door)).projects, (one) => one.id === refunds),
              (one) => one.installation,
            ),
          );
          const away = Option.getOrThrow(
            Option.map(
              Arr.findFirst((yield* boardOf(far)).projects, (one) => one.id === payments),
              (one) => one.installation,
            ),
          );
          const mine = yield* taskOf(door, "Say a duplicate refunds notice twice");
          const port = yield* listenerPort(first, second);
          yield* stopHost(second.world.state);
          yield* until(
            () => listening(port),
            (open) => !open,
          );
          const asked = {
            actions: [
              {
                kind: "task_file" as const,
                filings: [
                  { task: mine, project: { installation: here, id: refunds } },
                  { task: mine, project: { installation: away, id: payments } },
                ],
              },
            ],
            request: "file-twice",
          };
          const [half] = yield* door.act(asked);
          expect(Arr.map(half?.filed ?? [], (one) => one.result)).toEqual(["filed", "unavailable"]);
          yield* second.cli(["machine", "list"]);
          yield* until(
            () => listening(port),
            (open) => open,
          );
          const [again] = yield* door.act(asked);
          expect(Arr.map(again?.filed ?? [], (one) => one.result)).toEqual(["filed", "filed"]);
          expect((yield* cardOf(door, mine))?.projectId?.id).toBe(payments);
        }),
      [],
    ),
  ));

test("the Workflows a start can pick are those of the checkout it names", () =>
  proves(
    "collie-workflows-checkout-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        yield* save(`${world.home}/.collie/workflows`, ["asks.workflow.ts"]);
        const atRoot = yield* door.workflows({ project: "projects-root" });
        expect(Arr.map(atRoot, (one) => one.id)).toContain("asks");
        const asks = Arr.findFirst(atRoot, (one) => one.id === "asks");
        expect(Arr.map(Option.getOrThrow(asks).inputs, (one) => [one.name, one.strategy])).toEqual([
          ["goal", "goal"],
        ]);
        const task = yield* taskOf(door, "Say what the Projects root can start");
        const [started] = yield* door.act({
          actions: [
            {
              kind: "start" as const,
              workflow: "asks",
              task,
              inputs: { workspace: "projects-root", goal: "say it" },
            },
          ],
          request: "start-at-root",
        });
        expect(started?.note).not.toContain("no workflow");
        const run = (yield* cardOf(door, task))?.run ?? "";
        const shown = yield* collie(world, ["run", "show", run]).pipe(
          Effect.flatMap(({ envelope }) =>
            Schema.decodeUnknownEffect(
              Schema.Struct({ run: Schema.Struct({ cwd: Schema.String }) }),
            )(envelope.data),
          ),
          Effect.orDie,
        );
        expect(shown.run.cwd).toBe(world.home);
        const nowhere = yield* door.workflows({ project: "~/nowhere-at-all" }).pipe(Effect.flip);
        expect(nowhere.reason).toContain("no directory");
      }),
    [],
  ));

test("a create request answers the same after its Project is archived, and another Project is another request", () =>
  proves(
    "collie-project-create-replay-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const payments = yield* projectOf(door, "Payments");
        const platform = yield* projectOf(door, "CEGO Platform");
        const instruction = "Say a duplicate refunds notice twice";
        const asked = {
          actions: [{ kind: "create_task" as const, instruction, project: payments }],
          request: "create-1",
        };
        const [first] = yield* door.act(asked);
        expect(first?.state).toBe("applied");
        expect(
          (yield* collie(world, ["project", "archive", "--project", payments])).envelope.ok,
        ).toBe(true);
        const [again] = yield* door.act(asked);
        expect(again?.task).toBe(first?.task);
        const [elsewhere] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction, project: platform }],
          request: "create-1",
        });
        expect(elsewhere?.state).toBe("failed");
        expect((yield* projectIn(door, platform))?.tasks).toBe(0);
      }),
    [],
  ));
