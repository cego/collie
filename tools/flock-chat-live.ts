#!/usr/bin/env bun

import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Cause, Console, Deferred, Effect, FileSystem, Option, Path, Stream } from "effect";
import { openFlockChat } from "../desktop/src/bun/chat";
import { offerOf, opensOn, readPiConfig } from "../desktop/src/bun/chat-choices";
import { loopbackTools } from "../desktop/src/bun/chat-endpoint";
import { claudeCode } from "../desktop/src/bun/claude";
import { claudeDriver } from "../desktop/src/bun/claude-driver";
import { codexDriver } from "../desktop/src/bun/codex-driver";
import { chatDoor } from "../desktop/src/bun/flock-tools";
import { machineBoard } from "../desktop/src/bun/machine";
import { piDriver } from "../desktop/src/bun/pi-driver";
import { readUserMcpServers } from "../desktop/src/bun/session";
import { harnessName } from "../desktop/src/shared/chat-view";
import { chatBoards, EMPTY_FLOCK, flockOf } from "../desktop/src/shared/flock";
import { NO_FLOCK_SETTINGS } from "../desktop/src/shared/flock-settings";
import { readAudit } from "../src/audit";
import { currentEnv } from "../src/env";
import { frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import { platformLayer } from "../src/platform";
import { listProjects } from "../src/project";
import { recordsReadLayer } from "../src/records";
import { isRecord } from "../src/schema";
import { listTasks } from "../src/task";
import { exec } from "../test/support/command";
import { openHost, workspace } from "../test/support/host";

const turn = Effect.fn("FlockLive.turn")(function* (harness: string, said: string) {
  const { stateDir, home } = yield* currentEnv;
  if (stateDir !== `${process.cwd()}/state` || home !== `${process.cwd()}/home`) {
    return yield* Effect.fail("Expected the probe's disposable host and home");
  }
  const client = yield* frontDoor(socketOf(stateDir));
  const door = chatDoor(client);
  const ready = yield* Deferred.make<void, string>();
  let shown = EMPTY_FLOCK;
  yield* machineBoard({ name: "local", profile: "local" }, { board: client.board() }).pipe(
    flockOf,
    Stream.runForEach((flock) => {
      shown = flock;
      return Deferred.succeed(ready, undefined);
    }),
    Effect.catch((why) => Deferred.fail(ready, why)),
    Effect.forkScoped,
  );
  yield* Deferred.await(ready);
  const settings = { proactive: false, chatHarness: harness };
  const dir = `${home}/desktop`;
  const chat = yield* openFlockChat({
    dir,
    conversation: "flock@local",
    drivers: (context) =>
      loopbackTools(context).pipe(
        Effect.map((endpoint) => ({
          claude: claudeDriver(claudeCode, context),
          codex: codexDriver(context, endpoint, readUserMcpServers),
          pi: piDriver(context, endpoint, readUserMcpServers),
        })),
      ),
    machines: () =>
      Arr.map(chatBoards(shown, new Map()), ({ name, board, installation }) => ({
        name,
        board,
        local: true,
        door,
        ...(installation !== null && { installation }),
      })),
    projects: () => Arr.flatMap([...shown.machines.values()], ({ projects }) => projects),
    proactive: () => false,
    machineRule: () => undefined,
    setMachineRule: () => Effect.void,
    standingDirection: () => undefined,
    setStandingDirection: () => Effect.succeed(null),
    inSync: () => Effect.succeed(""),
    choice: () => opensOn(settings, NO_FLOCK_SETTINGS, readPiConfig(dir)),
    offered: (name) => offerOf(name, settings, NO_FLOCK_SETTINGS, readPiConfig(dir)),
    retold: Stream.empty,
    chatHarness: () => ({ harness, model: undefined, effort: undefined }),
    setChatHarness: () => Effect.succeed(null),
  });
  const events = yield* Stream.runCollect(chat.send(said, null, false));
  const transcript: Array<string> = [];
  for (const event of events) {
    switch (event.type) {
      case "TEXT_MESSAGE_START":
        transcript.push("\nAssistant: ");
        break;
      case "TOOL_CALL_START":
        transcript.push(`\n${event.toolCallName} `);
        break;
      case "TOOL_CALL_ARGS":
      case "TEXT_MESSAGE_CONTENT":
        transcript.push(event.delta);
        break;
      case "TOOL_CALL_RESULT":
        transcript.push(`\nResult: ${event.content}`);
        break;
      default:
        break;
    }
  }
  yield* Console.log(Arr.join(transcript, ""));
  const end = events.at(-1);
  if (end?.type !== "RUN_FINISHED") {
    return yield* Effect.fail(end?.type === "RUN_ERROR" ? end.message : "Turn ended early");
  }
});

const check = Effect.fn("FlockLive.check")(function* (
  state: string,
  name: string,
  goal: string,
  said: string,
) {
  const project = Option.getOrUndefined(
    Arr.findFirst(yield* listProjects, (one) => one.name === name),
  );
  const task = Option.getOrUndefined(
    Arr.findFirst(
      yield* listTasks,
      (one) =>
        project !== undefined &&
        one.project?.id === project.id &&
        (one.instruction === goal || one.instruction === `${goal}.`),
    ),
  );
  const audit = yield* readAudit(state);
  yield* Console.log(
    stringifyJson(
      {
        project: project?.id,
        name: project?.name,
        task: task?.id,
        filedIn: task?.project,
        goal: task?.instruction,
        audit: Arr.map(audit, ({ operation, actor, result }) => ({ operation, actor, result })),
      },
      2,
    ),
  );
  if (!project) {
    return "Project missing";
  }
  if (!task) {
    return "Task missing from the Project";
  }
  const byChat = (op: string, key: string, id: string) =>
    Arr.some(
      audit,
      ({ operation, actor, result }) =>
        operation === op &&
        actor.origin === "chat" &&
        actor.conversation === "flock@local" &&
        actor.said === said &&
        isRecord(result) &&
        result[key] === id,
    );
  if (!byChat("project_create", "project", project.id)) {
    return "Project missing the chat's words";
  }
  if (!byChat("create_task", "task", task.id)) {
    return "Task missing the chat's words";
  }
  return null;
});

interface Row {
  version: string;
  result: "not-run" | "pass" | "fail";
  reason: string;
}

const probe = Effect.fn("FlockLive.probe")(function* (
  harness: string,
  source: string,
  login: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.realPath((yield* workspace("flock-live-")).dir);
  const state = `${dir}/state`;
  const home = `${dir}/home`;
  const original = (yield* currentEnv).raw.PATH ?? "";
  const direct = Arr.join(
    Arr.filter(Str.split(original, ":"), (part) => !Str.endsWith("/shims")(part)),
    ":",
  );
  const path = Bun.which(harness, { PATH: direct }) === null ? original : direct;
  const options = {
    cwd: dir,
    env: {
      HOME: home,
      PATH: path,
      COLLIE_STATE_DIR: state,
      COLLIE_USER_DIR: `${dir}/install/user`,
      COLLIE_ROOT: `${dir}/install`,
      HC_SOCKET: `${dir}/hc.sock`,
    },
  };
  const command = Bun.which(harness, { PATH: path });
  if (command === null) {
    return { version: "—", result: "not-run", reason: "not installed" } as const;
  }
  const read = yield* exec([command, "--version"], options);
  if (read.exitCode !== 0) {
    return yield* Effect.fail("could not read version");
  }
  const version = Str.trim(read.stdout);
  if (!(yield* fs.exists(source))) {
    return { version, result: "not-run", reason: "no file login" } as const;
  }
  const target = `${home}/${login}`;
  yield* fs.makeDirectory((yield* Path.Path).dirname(target), { recursive: true });
  yield* fs.copyFile(source, target);
  const host = yield* openHost(state);
  yield* Effect.addFinalizer(() => host.stop);
  const name = `Reviews-${Str.split(dir, "-").at(-1)}`;
  const goal = "Review the release notes";
  const said = `Create a Project called ${name} and file a new Task into it: ${goal}.`;
  yield* Console.log(`\n## ${harnessName(harness)} ${version}\n\nHuman: ${said}`);
  const ran = yield* exec([process.execPath, import.meta.path, harness, said], options).pipe(
    Effect.timeout("4 minutes"),
  );
  yield* Console.log(ran.stdout);
  const missing = yield* check(state, name, goal, said).pipe(
    Effect.provide(recordsReadLayer(state)),
  );
  if (ran.exitCode !== 0) {
    yield* Console.log(ran.stderr);
    const reason = Str.split(Str.trim(ran.stderr), "\n")[0] || "Turn failed";
    const row: Row = {
      version,
      result: /not logged in|not signed in|no api key found/i.test(reason) ? "not-run" : "fail",
      reason,
    };
    return row;
  }
  const row: Row = { version, result: missing === null ? "pass" : "fail", reason: missing ?? "—" };
  return row;
}, Effect.scoped);

const live = Effect.gen(function* () {
  const { home, raw } = yield* currentEnv;
  const rows: Array<Row & { name: string }> = [];
  for (const [harness, source, login] of [
    [
      "claude",
      `${raw.CLAUDE_CONFIG_DIR ?? `${home}/.claude`}/.credentials.json`,
      ".claude/.credentials.json",
    ],
    ["codex", `${raw.CODEX_HOME ?? `${home}/.codex`}/auth.json`, ".codex/auth.json"],
    ["pi", `${raw.PI_CODING_AGENT_DIR ?? `${home}/.pi/agent`}/auth.json`, ".pi/agent/auth.json"],
  ] as const) {
    const row = yield* probe(harness, source, login).pipe(
      Effect.catchCause((cause) =>
        Effect.succeed<Row>({
          version: "—",
          result: "fail",
          reason: Str.split(Cause.pretty(cause), "\n")[0],
        }),
      ),
    );
    rows.push({ name: harnessName(harness), ...row });
  }
  yield* Console.log(
    Arr.join(
      [
        "| Harness | Version | Result | Reason |",
        "| --- | --- | --- | --- |",
        ...Arr.map(
          rows,
          (row) => `| ${row.name} | ${row.version} | ${row.result} | ${row.reason} |`,
        ),
      ],
      "\n",
    ),
  );
  if (Arr.some(rows, (row) => row.result === "fail")) {
    process.exitCode = 1;
  }
});

const main = Effect.gen(function* () {
  const [, , harness, said] = Bun.argv;
  if (harness && said) {
    yield* turn(harness, said);
  } else {
    yield* live;
  }
});
await Effect.runPromise(main.pipe(Effect.scoped, Effect.provide(platformLayer)));
