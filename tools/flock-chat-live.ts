#!/usr/bin/env bun

import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import {
  Cause,
  Clock,
  Console,
  Deferred,
  Effect,
  FileSystem,
  Option,
  Result,
  Schema,
  Stream,
} from "effect";
import { openFlockChat } from "../desktop/src/bun/chat";
import { offerOf, opensOn, readPiConfig } from "../desktop/src/bun/chat-choices";
import { loopbackTools } from "../desktop/src/bun/chat-endpoint";
import { claudeCode } from "../desktop/src/bun/claude";
import { claudeDriver } from "../desktop/src/bun/claude-driver";
import { codexDriver } from "../desktop/src/bun/codex-driver";
import { chatDoor } from "../desktop/src/bun/flock-tools";
import { fingerprint } from "../desktop/src/bun/given";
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
import { isRecord, isString } from "../src/schema";
import { listTasks } from "../src/task";
import { claudeLoginSource } from "../src/usage";
import type { ClaudeLoginSource } from "../src/usage";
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

const decodeLogin = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      claudeAiOauth: Schema.Struct({
        accessToken: Schema.NonEmptyString,
        expiresAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
      }),
    }),
  ),
);

const claudeConfig = (home: string) => ({ CLAUDE_CONFIG_DIR: `${home}/claude-config` });

export const claudeTurnLogin = Effect.fn("FlockLive.claudeTurnLogin")(function* (
  source: ClaudeLoginSource,
  home: string,
) {
  const login = Option.getOrNull(decodeLogin((yield* source.credentials) ?? ""))?.claudeAiOauth;
  if (!login) {
    return "no Claude Code login";
  }
  if (login.expiresAt != null && login.expiresAt <= (yield* Clock.currentTimeMillis)) {
    return "Claude Code login expired";
  }
  return { ...claudeConfig(home), CLAUDE_CODE_OAUTH_TOKEN: login.accessToken };
});

const decodeStore = Schema.decodeUnknownOption(
  Schema.Struct({
    cli_auth_credentials_store: Schema.optionalKey(
      Schema.Literals(["file", "keyring", "auto", "ephemeral"]),
    ),
    features: Schema.optionalKey(
      Schema.Struct({ secret_auth_storage: Schema.optionalKey(Schema.Boolean) }),
    ),
  }),
);

const decodeEncryptedLogin = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literals([0, 1]),
      secrets: Schema.Struct({ "global/CODEX_AUTH": Schema.optionalKey(Schema.NonEmptyString) }),
    }),
  ),
);

const codexKeyring = Effect.fn("FlockLive.codexKeyring")(function* (
  dir: string,
  path: string,
  encrypted: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = `${dir}/secrets/codex_auth.age`;
  if (encrypted && !(yield* fs.exists(file))) {
    return null;
  }
  const mac = process.platform === "darwin";
  const tool = mac ? "security" : "secret-tool";
  const command = Bun.which(tool, { PATH: path });
  if (command === null) {
    return yield* Effect.fail(`Codex keyring needs ${tool}`);
  }
  const service = encrypted ? "codex" : "Codex Auth";
  const account = `${encrypted ? "secrets" : "cli"}|${fingerprint(yield* fs.realPath(dir))}`;
  const read = yield* exec(
    mac
      ? [command, "find-generic-password", "-s", service, "-a", account, "-w"]
      : [command, "lookup", "service", service, "username", account],
  ).pipe(Effect.timeout("10 seconds"));
  const value = Str.trim(read.stdout);
  if (read.exitCode !== 0 || !value) {
    const absent = mac ? read.exitCode === 44 : read.exitCode === 1 && !Str.trim(read.stderr);
    if (!encrypted && absent) {
      return null;
    }
    return yield* Effect.fail("Could not read the Codex keyring");
  }
  if (!encrypted) {
    return value;
  }
  const contents = yield* fs.readFile(file);
  const { Decrypter } = yield* Effect.promise(() => import("age-encryption"));
  const reader = new Decrypter();
  reader.addPassphrase(value);
  const text = yield* Effect.tryPromise({
    try: () => reader.decrypt(contents, "text"),
    catch: () => "Could not open the encrypted Codex login",
  });
  const login = decodeEncryptedLogin(text);
  if (Option.isNone(login)) {
    return yield* Effect.fail("Unrecognized encrypted Codex login");
  }
  return login.value.secrets["global/CODEX_AUTH"] ?? null;
});

const codexSource = Effect.fn("FlockLive.codexSource")(function* (dir: string, path: string) {
  const fs = yield* FileSystem.FileSystem;
  const config = `${dir}/config.toml`;
  const text = (yield* fs.exists(config)) ? yield* fs.readFileString(config) : "";
  const settings = Result.getSuccess(Result.try(() => Bun.TOML.parse(text))).pipe(
    Option.flatMap(decodeStore),
  );
  if (Option.isNone(settings)) {
    return yield* Effect.fail("Could not read Codex login storage settings");
  }
  const store = settings.value.cli_auth_credentials_store ?? "file";
  if (store === "ephemeral") {
    return null;
  }
  const file = `${dir}/auth.json`;
  const fromFile = fs.readFileString(file);
  if (store === "file") {
    return (yield* fs.exists(file)) ? yield* fromFile : null;
  }
  const keyring = codexKeyring(dir, path, settings.value.features?.secret_auth_storage ?? false);
  if (store === "keyring" || !(yield* fs.exists(file))) {
    return yield* keyring;
  }
  return (yield* keyring.pipe(Effect.orElseSucceed(() => null))) ?? (yield* fromFile);
});

const decodeCodex = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      OPENAI_API_KEY: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
      personal_access_token: Schema.optionalKey(Schema.NonEmptyString),
      tokens: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            access_token: Schema.NonEmptyString,
            id_token: Schema.NonEmptyString,
            account_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
      last_refresh: Schema.optionalKey(Schema.String),
    }),
  ),
);

const codexLogin = (text: string) => {
  const login = Option.getOrNull(decodeCodex(text));
  if (login?.personal_access_token) {
    return { personal_access_token: login.personal_access_token };
  }
  if (login?.OPENAI_API_KEY) {
    return { OPENAI_API_KEY: login.OPENAI_API_KEY };
  }
  if (!login?.tokens || !login.last_refresh) {
    return "no Codex login";
  }
  return {
    auth_mode: "chatgptAuthTokens",
    tokens: { ...login.tokens, refresh_token: "" },
    last_refresh: login.last_refresh,
  };
};

const PiCredential = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("oauth"),
    access: Schema.NonEmptyString,
    expires: Schema.Finite,
    accountId: Schema.optionalKey(Schema.String),
    enterpriseUrl: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("api_key"),
    key: Schema.optionalKey(Schema.String),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
]);
const decodePi = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, PiCredential)),
);

const piLogin = (text: string, now: number) => {
  const credentials = Option.getOrNull(decodePi(text));
  if (!credentials) {
    return "no Pi login";
  }
  const usable = Rec.filterMap(credentials, (credential) => {
    if (credential.type === "oauth" && credential.expires <= now + 5 * 60_000) {
      return Result.failVoid;
    }
    return Result.succeed(
      credential.type === "oauth" ? { ...credential, refresh: "" } : credential,
    );
  });
  return Rec.isEmptyRecord(usable) ? "no Pi login usable without refresh" : usable;
};

export const turnLogin = Effect.fn("FlockLive.turnLogin")(function* (
  harness: string,
  home: string,
) {
  const env = yield* currentEnv;
  if (harness === "claude") {
    return yield* claudeTurnLogin(yield* claudeLoginSource(env), home);
  }
  const fs = yield* FileSystem.FileSystem;
  const dir = harness === "codex" ? ".codex" : ".pi/agent";
  const config = harness === "codex" ? env.raw.CODEX_HOME : env.raw.PI_CODING_AGENT_DIR;
  const source = config ?? `${env.home}/${dir}`;
  const file = `${source}/auth.json`;
  const text =
    harness === "codex"
      ? yield* codexSource(source, env.raw.PATH ?? "")
      : (yield* fs.exists(file))
        ? yield* fs.readFileString(file)
        : null;
  if (text === null) {
    return `no ${harnessName(harness)} login`;
  }
  const login =
    harness === "codex" ? codexLogin(text) : piLogin(text, yield* Clock.currentTimeMillis);
  if (isString(login)) {
    return login;
  }
  yield* fs.makeDirectory(`${home}/${dir}`, { recursive: true });
  yield* fs.writeFileString(`${home}/${dir}/auth.json`, stringifyJson(login), {
    mode: 0o600,
  });
  return {};
});

const probe = Effect.fn("FlockLive.probe")(function* (harness: string) {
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
      ...claudeConfig(home),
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
  const login = yield* turnLogin(harness, home);
  if (isString(login)) {
    return { version, result: "not-run", reason: login } as const;
  }
  const host = yield* openHost(state, { env: claudeConfig(home) });
  yield* Effect.addFinalizer(() => host.stop);
  const name = `Reviews-${Str.split(dir, "-").at(-1)}`;
  const goal = "Review the release notes";
  const said = `Create a Project called ${name} and file a new Task into it: ${goal}.`;
  yield* Console.log(`\n## ${harnessName(harness)} ${version}\n\nHuman: ${said}`);
  const ran = yield* exec([process.execPath, import.meta.path, harness, said], {
    ...options,
    env: { ...options.env, ...login },
  }).pipe(Effect.timeout("4 minutes"));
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
  const rows: Array<Row & { name: string }> = [];
  for (const harness of ["claude", "codex", "pi"]) {
    const row = yield* probe(harness).pipe(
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
if (import.meta.main) {
  await Effect.runPromise(main.pipe(Effect.scoped, Effect.provide(platformLayer)));
}
