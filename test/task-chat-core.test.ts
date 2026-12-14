import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema, Stream, SubscriptionRef } from "effect";
import { readAudit } from "../src/audit";
import type { TaskView } from "../src/board-model";
import { connect, frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import type { FakeHc } from "./support/fake-hc";
import { stopHost, until } from "./support/host";
import { hostRecords, registeredAt } from "./support/records";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const Logged = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.String,
    params: Schema.optionalKey(
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        cwd: Schema.optionalKey(Schema.String),
        argv: Schema.optionalKey(Schema.Array(Schema.String)),
        labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
  }),
);

const Opened = Schema.Struct({ terminal: Schema.String, attach: Schema.String });
const Said = Schema.Struct({ text: Schema.String });

const hostEnvOf = (world: World, core: FakeHc) => ({
  HC_SOCKET: core.socketPath,
  HERDR_SOCKET_PATH: `${world.home}/herdr.sock`,
});

const launchesFor = (core: FakeHc, task: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(core.logPath).pipe(Effect.orElseSucceed(() => ""));
    return Arr.filter(
      Arr.filterMap(Str.split(text, "\n"), (line) => Schema.decodeResult(Logged)(line)),
      (call) => call.cmd === "terminal.run" && Rec.values(call.params?.labels ?? {}).includes(task),
    );
  });

const created = (world: World, label: string) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const [made] = yield* door.act({
      actions: [{ kind: "create_task" as const, instruction: label }],
      request: `create-${label}`,
    });
    return made?.task ?? "";
  });

const chatOf = (world: World, task: string, request: string) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const [opened] = yield* door.act({ actions: [{ kind: "task_chat" as const, task }], request });
    return opened?.chat;
  });

const flagOf = (argv: ReadonlyArray<string>, flag: string) => argv[argv.indexOf(flag) + 1] ?? "";

const auditOf = (state: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    hostRecords(state, readAudit(state).pipe(Effect.provideService(FileSystem.FileSystem, fs))),
  );

test("task_chat opens one Task chat on core in the Task's checkout, with its context, Collie tools and the task-turn hook, and finds it again", () =>
  proves(
    "collie-task-chat-core-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Handle duplicate refunds");
        const door = yield* frontDoor(socketOf(world.state));
        const started = yield* door.start({
          project: world.project,
          id: "plain",
          request: "start-1",
          input: { note: "refunds" },
          task,
        });
        const checkout = `${world.home}/worktrees/refunds`;
        yield* fs.makeDirectory(checkout, { recursive: true });
        // WARNING: the host keeps its Runs in memory, so the checkout is written while it is down.
        yield* stopHost(world.state);
        const db = new Database(`${world.state}/host.db`);
        db.query("UPDATE collie_runs SET checkout = ? WHERE run = ?").run(
          stringifyJson({
            cwd: checkout,
            branch: "refunds",
            workspace: null,
            worktree: {
              path: checkout,
              branch: "refunds",
              created_by_collie: true,
              managed_by: "git",
              workspace_id: null,
            },
          }),
          started.runId,
        );
        db.close();
        yield* connect(world.state, { hostEnv });

        const first = yield* chatOf(world, task, "chat-1");
        const second = yield* chatOf(world, task, "chat-2");
        expect(first?.terminal).toBeString();
        expect(second?.terminal).toBe(first?.terminal);

        const launches = yield* launchesFor(core, task);
        expect(launches).toHaveLength(1);
        const launch = launches[0]!.params!;
        expect(launch.name).toBe(first?.terminal);
        expect(launch.cwd).toBe(checkout);
        const argv = launch.argv ?? [];
        expect(argv[0]).toBe("claude");
        expect(yield* fs.readFileString(flagOf(argv, "--append-system-prompt-file"))).toContain(
          'This is the chat of the Task "Handle duplicate refunds"',
        );
        expect(yield* fs.readFileString(flagOf(argv, "--mcp-config"))).toContain('"mcp"');
        expect(yield* fs.readFileString(flagOf(argv, "--settings"))).toContain(
          `chat task-turn --task ${task}`,
        );
      }),
    ["plain.workflow.ts"],
  ));

test("task_chat for a Task with no checkout on disk opens it in the Task's own folder under the state directory", () =>
  proves(
    "collie-task-chat-own-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const task = yield* created(world, "Write the release notes");
        yield* chatOf(world, task, "chat-1");
        const launches = yield* launchesFor(core, task);
        expect(Arr.map(launches, (one) => one.params?.cwd)).toEqual([
          `${world.state}/task-chats/${task}`,
        ]);
      }),
    [],
  ));

test("collie task chat for a Task that does not exist is invalid_input and launches nothing", () =>
  proves(
    "collie-task-chat-missing-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const asked = yield* collie(world, ["task", "chat", "task-nope"], hostEnv);
        expect(asked.envelope.ok).toBe(false);
        expect(asked.envelope.error?.code).toBe("invalid_input");
        expect(asked.envelope.error?.message).toContain('No Task "task-nope"');
        expect(yield* launchesFor(core, "task-nope")).toEqual([]);
      }),
    [],
  ));

test("the board says which Task has a chat, with the status core reports, until it ends", () =>
  proves(
    "collie-task-chat-board-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const talked = yield* created(world, "Talk it through");
        const quiet = yield* created(world, "Leave it be");
        const door = yield* frontDoor(socketOf(world.state));
        const drawn = yield* SubscriptionRef.make<ReadonlyMap<string, TaskView>>(new Map());
        yield* door.board().pipe(
          Stream.runForEach((one) =>
            SubscriptionRef.update(drawn, (cards) => {
              const message = one;
              const next = new Map(message._tag === "Snapshot" ? [] : cards);
              if (message._tag === "Snapshot") {
                for (const task of message.tasks) {
                  next.set(task.id, task);
                }
              } else if (message._tag === "Upsert") {
                next.set(message.task.id, message.task);
              } else if (message._tag === "Remove") {
                next.delete(message.id);
              }
              return next;
            }),
          ),
          Effect.forkScoped,
        );
        const cardsWhen = (wanted: (cards: ReadonlyMap<string, TaskView>) => boolean) =>
          until(() => SubscriptionRef.get(drawn), wanted);

        const opened = yield* chatOf(world, talked, "chat-1");
        const terminal = opened?.terminal ?? "";
        yield* core.report(terminal, "working");
        const working = yield* cardsWhen((cards) => cards.get(talked)?.chat?.status === "working");
        expect(working.get(talked)?.chat).toMatchObject({ terminal, harness: "claude" });
        expect(working.get(quiet)).toBeDefined();
        expect(working.get(quiet)?.chat).toBeUndefined();

        yield* core.report(terminal, "blocked");
        yield* cardsWhen((cards) => cards.get(talked)?.chat?.status === "blocked");

        yield* core.exit(terminal, 0);
        const ended = yield* cardsWhen(
          (cards) => cards.has(talked) && cards.get(talked)?.chat === undefined,
        );
        expect(ended.get(quiet)?.chat).toBeUndefined();
      }),
    [],
  ));

test("collie task chat names the terminal and how to attach, and the host records the CLI as asking", () =>
  proves(
    "collie-task-chat-cli-core-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Ask from a shell");
        const asked = yield* collie(
          world,
          ["task", "chat", task, "--request-id", "cli-chat"],
          hostEnv,
        );
        expect(asked.envelope.ok).toBe(true);
        const opened = yield* Schema.decodeUnknownEffect(Opened)(asked.envelope.data);
        expect(opened.attach).toContain(opened.terminal);
        expect(Arr.map(yield* launchesFor(core, task), (one) => one.params?.name)).toEqual([
          opened.terminal,
        ]);
        const line = Option.getOrUndefined(
          Arr.findFirst(
            yield* auditOf(world.state),
            (one) => one.operation === "task_chat" && one.request === "cli-chat:0",
          ),
        );
        expect(line?.actor.origin).toStartWith("cli");
      }),
    [],
  ));

test("an agent takes task_chat through Collie tools, gets the Task's live chat, and is recorded as asking", () =>
  proves(
    "collie-task-chat-agent-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Ask from an agent");
        const opened = yield* chatOf(world, task, "board-chat");

        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${world.home}/outputs.json`,
          '[{"verdict":"built"}]',
        );
        const start = yield* collie(
          world,
          ["run", "start", "attended", "--input", "work=identity"],
          hostEnv,
        );
        const { runId } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ runId: Schema.String }),
        )(start.envelope.data);
        const registered = yield* until(
          () => registeredAt(world.state),
          (entries) => Arr.some(entries, (entry) => entry.runId === runId),
        );
        const agent = Option.getOrUndefined(
          Arr.findFirst(registered, (entry) => entry.runId === runId),
        )!;
        const told = yield* collie(
          world,
          [
            "tools",
            "call",
            "collie_do",
            "--input",
            stringifyJson({
              actions: [{ kind: "task_chat", task }],
              request_id: "agent-chat",
            }),
          ],
          { ...hostEnv, COLLIE_RUN: runId, COLLIE_AGENT: agent.agent },
        );
        const said = yield* Schema.decodeUnknownEffect(Said)(told.envelope.data);
        expect(said.text).toContain("task_chat: applied");
        expect(said.text).toContain(opened?.terminal ?? "no terminal");
        expect(yield* launchesFor(core, task)).toHaveLength(1);
        const line = Option.getOrUndefined(
          Arr.findFirst(
            yield* auditOf(world.state),
            (one) => one.operation === "task_chat" && one.request === "agent-chat-0:0",
          ),
        );
        expect(line?.actor).toMatchObject({
          origin: "agent",
          from: { run: runId, agent: agent.agent },
        });
      }),
    ["attended.workflow.ts"],
  ));
