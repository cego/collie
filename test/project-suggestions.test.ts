import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema, Stream } from "effect";
import type { BoardMessage, BoardSnapshot } from "../src/board-model";
import { readAudit } from "../src/audit";
import { writeConfigValue } from "../src/config";
import { frontDoor, socketOf } from "../src/host";
import { exec } from "./support/command";
import { until } from "./support/host";
import { memoryRecords } from "./support/effect";
import { answerLinear, standIn } from "./support/linear-standin";
import { collie, collieAtTerminal, proves } from "./support/world";
import type { World } from "./support/world";
type Door = Effect.Success<ReturnType<typeof frontDoor>>;
const hostOf = (world: World) =>
  Effect.andThen(collie(world, ["board"]), frontDoor(socketOf(world.state)));
const snapshotOf = (door: Door) =>
  door.boardFresh().pipe(
    Effect.filterOrElse(
      (first): first is BoardSnapshot => first._tag === "Snapshot",
      () => Effect.die(new Error("the host sent no board")),
    ),
  );
const suggestionsOf = (door: Door) =>
  Effect.map(snapshotOf(door), (board) => board.suggestions ?? []);
const acted = (door: Door, action: Schema.Json, request: string) =>
  door.act({ actions: [action], request }).pipe(
    Effect.map(([one]) => one),
    Effect.orDie,
  );
const checkout = Effect.fn("test.checkout")(function* (dir: string, origin: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
  yield* exec(["git", "init", "-q"], { cwd: dir });
  yield* exec(["git", "remote", "add", "origin", origin], { cwd: dir });
  return dir;
});
const Started = Schema.Struct({ runId: Schema.String });
const runIn = Effect.fn("test.runIn")(function* (
  world: World,
  door: Door,
  at: string,
  task?: string,
) {
  const started = yield* collie(
    world,
    [
      "run",
      "start",
      "hello",
      "--input",
      "name=mk",
      ...(task === undefined ? [] : ["--task", task]),
    ],
    { COLLIE_CWD: at },
  );
  const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data).pipe(
    Effect.orDie,
  );
  return yield* until(
    () =>
      Effect.map(snapshotOf(door), (board) =>
        Option.map(
          Arr.findFirst(board.tasks, (one) => one.runs.includes(runId)),
          (one) => one.id,
        ),
      ),
    Option.isSome,
  ).pipe(Effect.map(Option.getOrThrow));
});
const projectsRootIn = (world: World) =>
  Effect.as(
    writeConfigValue(world.config, "projects.root", `${world.home}/work`),
    `${world.home}/work`,
  );

test("an unsorted Task working under the Projects root suggests its repository's Project, and one outside it, one a Project names or one with two repositories does not", () =>
  proves(
    "collie-suggested-repository-",
    (world) =>
      Effect.gen(function* () {
        const root = yield* projectsRootIn(world);
        const content = yield* checkout(
          `${root}/spilnu/content`,
          "git@github.com:Spilnu/Content.git",
        );
        const named = yield* checkout(`${root}/cego/collie`, "https://github.com/cego/collie.git");
        const alpha = yield* checkout(`${root}/cego/alpha`, "https://github.com/cego/alpha.git");
        const beta = yield* checkout(`${root}/cego/beta`, "https://github.com/cego/beta.git");
        const outside = yield* checkout(
          `${world.home}/elsewhere/herdr`,
          "https://github.com/cego/herdr.git",
        );
        const door = yield* hostOf(world);
        expect(
          (yield* acted(
            door,
            { kind: "project_create", name: "Collie", repository: named },
            "collie",
          ))?.state,
        ).toBe("applied");
        const task = yield* runIn(world, door, content);
        yield* runIn(world, door, named);
        yield* runIn(world, door, outside);
        const both = yield* runIn(world, door, alpha);
        yield* runIn(world, door, beta, both);
        expect(yield* suggestionsOf(door)).toEqual([
          {
            key: "repo:github.com/spilnu/content",
            name: "Content",
            repository: "github.com/spilnu/content",
            forge: "github",
            tasks: [task],
          },
        ]);
      }),
    ["hello.workflow.ts"],
  ));

test("a board subscriber is sent the suggestion a Run's checkout under the Projects root makes, without asking again", () =>
  proves(
    "collie-suggested-pushed-",
    (world) =>
      Effect.gen(function* () {
        const root = yield* projectsRootIn(world);
        const content = yield* checkout(
          `${root}/spilnu/content`,
          "https://github.com/spilnu/content",
        );
        const door = yield* hostOf(world);
        expect(yield* door.capabilities()).toMatchObject({ projectSuggestions: true });
        const heard: Array<BoardMessage> = [];
        yield* door.board().pipe(
          Stream.runForEach((message) => Effect.sync(() => void heard.push(message))),
          Effect.forkScoped,
        );
        yield* until(
          () => Effect.sync(() => heard.length),
          (count) => count > 0,
        );
        const task = yield* runIn(world, door, content);
        const pushed = yield* until(
          () =>
            Effect.sync(() =>
              Arr.findFirst(
                heard,
                (message) => message._tag === "Projects" && (message.suggestions ?? []).length > 0,
              ),
            ),
          Option.isSome,
        );
        expect(Option.getOrThrow(pushed)).toMatchObject({
          _tag: "Projects",
          suggestions: [{ key: "repo:github.com/spilnu/content", name: "Content", tasks: [task] }],
        });
      }),
    ["hello.workflow.ts"],
  ));

const viewOf = (door: Door, id: string) =>
  Effect.map(snapshotOf(door), (board) =>
    Option.getOrNull(Arr.findFirst(board.projects ?? [], (one) => one.id === id)),
  );
const cardOf = (door: Door, id: string) =>
  Effect.map(snapshotOf(door), (board) =>
    Option.getOrNull(Arr.findFirst(board.tasks, (one) => one.id === id)),
  );

test("a Project created from a suggestion takes its name and repository, moves its Tasks in and records where it came from, and the key is then refused", () =>
  proves(
    "collie-suggested-create-",
    (world) =>
      Effect.gen(function* () {
        const root = yield* projectsRootIn(world);
        const content = yield* checkout(
          `${root}/spilnu/content`,
          "https://github.com/spilnu/content",
        );
        const door = yield* hostOf(world);
        const desktop = yield* frontDoor(socketOf(world.state));
        yield* desktop.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const task = yield* runIn(world, door, content);
        const key = "repo:github.com/spilnu/content";
        const made = yield* acted(desktop, { kind: "project_create", suggestion: key }, "create-1");
        expect(made).toMatchObject({
          state: "applied",
          note: expect.stringContaining("moving 1 Task in"),
        });
        expect(yield* viewOf(door, made?.project ?? "")).toMatchObject({
          name: "Content",
          repository: "github.com/spilnu/content",
          forge: "github",
          tasks: 1,
          origin: { suggestion: key, by: "desktop", auto: false, moved: [task] },
        });
        expect((yield* cardOf(door, task))?.projectId?.id).toBe(made?.project);
        expect(yield* suggestionsOf(door)).toEqual([]);
        const again = yield* acted(
          desktop,
          { kind: "project_create", suggestion: key },
          "create-2",
        );
        expect(again).toMatchObject({
          state: "failed",
          note: expect.stringContaining("not suggested now"),
        });
        const audit = yield* readAudit(world.state).pipe(Effect.provide(memoryRecords));
        expect(
          Arr.map(
            Arr.filter(audit, (line) => line.operation === "project_create"),
            (line) => line.actor.origin,
          ),
        ).toContain("desktop");
      }),
    ["hello.workflow.ts"],
  ));

test("under ask me an agent's create from a suggestion and its dismissal are refused and leave it served, while chat in the human's words dismisses one and creates another as itself", () =>
  proves(
    "collie-suggested-authority-",
    (world) =>
      Effect.gen(function* () {
        const root = yield* projectsRootIn(world);
        const alpha = yield* checkout(`${root}/cego/alpha`, "https://github.com/cego/alpha.git");
        const beta = yield* checkout(`${root}/cego/beta`, "https://github.com/cego/beta.git");
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${world.state}/agents`, { recursive: true }).pipe(Effect.orDie);
        yield* fs
          .writeFileString(
            `${world.state}/agents/test.json`,
            yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))([
              {
                role: "implementer",
                agent: "build-1",
                paneId: "p-1",
                workspaceId: null,
                runId: "run-1",
                workflow: "implement",
                at: "2026-11-04T09:00:00.000Z",
              },
            ]),
          )
          .pipe(Effect.orDie);
        const door = yield* hostOf(world);
        const agent = yield* frontDoor(socketOf(world.state));
        yield* agent.declare({ frontDoor: "agent", from: { agent: "build-1" } });
        const chat = yield* frontDoor(socketOf(world.state));
        yield* chat.declare({
          frontDoor: "chat",
          conversation: "flock@mk-pc",
          said: "make those Projects",
        });
        yield* runIn(world, door, alpha);
        const task = yield* runIn(world, door, beta);
        const [alphaKey, betaKey] = ["repo:github.com/cego/alpha", "repo:github.com/cego/beta"];
        const refused = [
          yield* acted(agent, { kind: "project_create", suggestion: betaKey }, "agent-create"),
          yield* acted(
            agent,
            { kind: "project_suggestion_dismiss", key: alphaKey },
            "agent-dismiss",
          ),
        ];
        for (const one of refused) {
          expect(one).toMatchObject({ state: "failed", note: expect.stringContaining('"ask me"') });
        }
        expect(Arr.map(yield* suggestionsOf(door), (one) => one.key)).toEqual([alphaKey, betaKey]);

        const dismissed = yield* acted(
          chat,
          { kind: "project_suggestion_dismiss", key: alphaKey },
          "chat-dismiss",
        );
        expect(dismissed?.state).toBe("applied");
        expect(Arr.map(yield* suggestionsOf(door), (one) => one.key)).toEqual([betaKey]);
        const made = yield* acted(
          chat,
          { kind: "project_create", suggestion: betaKey },
          "chat-create",
        );
        expect(made?.state).toBe("applied");
        expect(yield* viewOf(door, made?.project ?? "")).toMatchObject({
          name: "Beta",
          repository: "github.com/cego/beta",
          tasks: 1,
          origin: { suggestion: betaKey, by: "chat", auto: false, moved: [task] },
        });
        expect(yield* suggestionsOf(door)).toEqual([]);

        const audit = yield* readAudit(world.state).pipe(Effect.provide(memoryRecords));
        const by = (operation: string) =>
          Arr.map(
            Arr.filter(audit, (line) => line.operation === operation),
            (line) => line.actor.origin,
          );
        expect(by("project_suggestion_dismiss")).toEqual(["chat"]);
        expect(by("project_create")).toEqual(["chat"]);
      }),
    ["hello.workflow.ts"],
  ));

const Receipt = Schema.Struct({ installation: Schema.String, task: Schema.String });

test("an issue taken in keeps its Linear project: Tasks outside any repository suggest it, a repository whose issues share one carries it, and a Task moved while the Project is made is skipped", () => {
  const linear = standIn();
  let meanwhile: (() => Promise<void>) | undefined;
  const answer = answerLinear(linear);
  return proves(
    "collie-suggested-linear-",
    (world) =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              fetch: (request) =>
                answer(request).then((response) => {
                  const move = meanwhile;
                  if (linear.seen.at(-1)?.operation !== "LinkProject" || move === undefined) {
                    return response;
                  }
                  meanwhile = undefined;
                  return move().then(() => response);
                }),
            }),
          ),
          (one) => Effect.promise(() => one.stop(true)),
        );
        const fs = yield* FileSystem.FileSystem;
        yield* fs
          .makeDirectory(`${world.home}/.config/linear`, { recursive: true })
          .pipe(Effect.orDie);
        yield* fs
          .writeFileString(
            `${world.home}/.config/linear/env`,
            `LINEAR_API_KEY=${linear.key}\nLINEAR_API_URL=http://127.0.0.1:${server.port}/graphql\n`,
          )
          .pipe(Effect.orDie);
        const root = yield* projectsRootIn(world);
        const payments = yield* checkout(
          `${root}/cego/payments`,
          "https://github.com/cego/payments.git",
        );
        const door = yield* hostOf(world);
        const intake = (issue: string, extra: ReadonlyArray<string> = []) =>
          collie(world, ["task", "intake", "--issue", issue, ...extra]).pipe(
            Effect.flatMap((done) => Schema.decodeUnknownEffect(Receipt)(done.envelope.data)),
            Effect.orDie,
          );
        const inRepository = yield* intake("PAY-1");
        yield* runIn(world, door, payments, inRepository.task);
        const first = yield* intake("PAY-60");
        const second = yield* intake("PAY-60", ["--distinct", "--request-id", "pay-60-again"]);
        const [v2, ops] = Arr.map(linear.projects, ({ id, name, url }) => ({ id, name, url }));
        const opsKey = `linear:${ops?.id}`;
        expect(yield* suggestionsOf(door)).toEqual([
          {
            key: opsKey,
            name: "Payments ops",
            linear: ops,
            tasks: Arr.sort([first.task, second.task], Order.String),
          },
          {
            key: "repo:github.com/cego/payments",
            name: "Payments v2",
            repository: "github.com/cego/payments",
            forge: "github",
            linear: v2,
            tasks: [inRepository.task],
          },
        ]);

        const desktop = yield* frontDoor(socketOf(world.state));
        yield* desktop.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const elsewhere = yield* acted(
          desktop,
          { kind: "project_create", name: "Elsewhere" },
          "elsewhere",
        );
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        meanwhile = () =>
          run(
            door
              .act({
                actions: [
                  {
                    kind: "task_file",
                    filings: [
                      {
                        task: second.task,
                        project: {
                          installation: second.installation,
                          id: elsewhere?.project ?? "",
                        },
                      },
                    ],
                  },
                ],
                request: "moved-meanwhile",
              })
              .pipe(Effect.asVoid),
          );
        const made = yield* acted(
          desktop,
          { kind: "project_create", suggestion: opsKey },
          "from-ops",
        );
        expect(made).toMatchObject({
          state: "applied",
          note: expect.stringContaining(`skipped ${second.task}`),
        });
        expect(yield* viewOf(door, made?.project ?? "")).toMatchObject({
          name: "Payments ops",
          linear: { name: "Payments ops", url: ops?.url },
          tasks: 1,
          origin: { suggestion: opsKey, by: "desktop", auto: false, moved: [first.task] },
        });
        expect((yield* cardOf(door, second.task))?.projectId?.id).toBe(elsewhere?.project);
      }),
    ["hello.workflow.ts"],
  );
});

test("the CLI lists the suggestions, a terminal dismisses one and creates a Project from another, and a script's create is refused under ask me", () =>
  proves(
    "collie-suggested-cli-",
    (world) =>
      Effect.gen(function* () {
        const root = yield* projectsRootIn(world);
        const alpha = yield* checkout(`${root}/cego/alpha`, "https://github.com/cego/alpha.git");
        const beta = yield* checkout(`${root}/cego/beta`, "https://github.com/cego/beta.git");
        const door = yield* hostOf(world);
        yield* runIn(world, door, alpha);
        const task = yield* runIn(world, door, beta);
        const [alphaKey, betaKey] = ["repo:github.com/cego/alpha", "repo:github.com/cego/beta"];
        const listed = yield* collie(world, ["project", "suggestions"]);
        expect(listed.envelope).toMatchObject({
          ok: true,
          data: {
            suggestions: [
              { key: alphaKey, name: "Alpha" },
              { key: betaKey, name: "Beta", tasks: [task] },
            ],
          },
        });
        const scripted = yield* collie(world, ["project", "create", "--suggestion", betaKey]);
        expect(scripted.envelope).toMatchObject({
          ok: false,
          error: { message: expect.stringContaining('"ask me"') },
        });
        const dismissed = yield* collieAtTerminal(world, [
          "project",
          "dismiss-suggestion",
          alphaKey,
        ]);
        expect(dismissed).toMatchObject({ exit: 0, output: expect.stringContaining(alphaKey) });
        const made = yield* collieAtTerminal(world, ["project", "create", "--suggestion", betaKey]);
        expect(made).toMatchObject({ exit: 0, output: expect.stringContaining('"Beta"') });
        const after = yield* collie(world, ["project", "suggestions"]);
        expect(after.envelope).toMatchObject({ ok: true, data: { suggestions: [] } });
        const projects = yield* snapshotOf(door);
        expect(Arr.map(projects.projects ?? [], (one) => [one.name, one.origin?.by])).toEqual([
          ["Beta", "cli-tty"],
        ]);
      }),
    ["hello.workflow.ts"],
  ));
