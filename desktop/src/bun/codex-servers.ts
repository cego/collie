import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { homedir } from "node:os";
import { Effect, FileSystem, Option, Result, Schema, flow } from "effect";
import { childEnv } from "./login-env";
import type { UserMcpServer, UserMcpServers } from "./session";

const Strings = Schema.Record(Schema.String, Schema.String);
const OwnServer = Schema.Struct({
  url: Schema.optionalKey(Schema.String),
  bearer_token_env_var: Schema.optionalKey(Schema.String),
  env_http_headers: Schema.optionalKey(Strings),
  env_vars: Schema.optionalKey(
    Schema.Array(Schema.Union([Schema.String, Schema.Struct({ name: Schema.String })])),
  ),
});
export type CodexOwnServers = Readonly<Record<string, typeof OwnServer.Type>>;

export interface CodexServers {
  readonly given: ReadonlyArray<string>;
  readonly left: ReadonlyArray<{ readonly name: string; readonly why: string }>;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly files: Readonly<Record<string, string>>;
}

export interface CodexServersAt {
  readonly envDir: string;
  readonly inherited: Readonly<Record<string, string | undefined>>;
}

const decodeStdio = Schema.decodeUnknownOption(
  Schema.Struct({
    command: Schema.String,
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Strings),
  }),
);
const decodeOwn = Schema.decodeUnknownOption(
  Schema.Struct({
    mcp_servers: Schema.optionalKey(Schema.Record(Schema.String, OwnServer)),
  }),
);

export const codexOwnServers: (configToml: string) => CodexOwnServers = (configToml) =>
  Option.match(
    Result.getSuccess(Result.try(() => Bun.TOML.parse(configToml))).pipe(Option.flatMap(decodeOwn)),
    { onNone: () => ({}), onSome: (config) => config.mcp_servers ?? {} },
  );

export const readCodexOwnServers = (dir: string) => {
  const home = childEnv().CODEX_HOME ?? `${homedir()}/.codex`;
  return Bun.file(`${Str.startsWith("/")(home) ? home : `${dir}/${home}`}/config.toml`)
    .text()
    .then(codexOwnServers, () => ({}));
};

export const writeCodexServerFiles = (envDir: string, files: CodexServers["files"]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(envDir, { recursive: true, mode: 0o700 });
    yield* Effect.forEach(Rec.toEntries(files), ([path, content]) =>
      fs.writeFileString(path, content, { mode: 0o600 }),
    );
  });

const json = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Json)), Result.getOrThrow);
const toml = (text: string) => Str.replaceAll("\u007f", String.raw`\u007f`)(json(text));
const tomlList = (texts: ReadonlyArray<string>) => `[${Arr.join(Arr.map(texts, toml), ", ")}]`;
const table = (entries: Readonly<Record<string, string>>) =>
  `{${Arr.join(
    Arr.map(Rec.toEntries(entries), ([key, value]) => `${toml(key)} = ${toml(value)}`),
    ", ",
  )}}`;
const shellQuoted = (text: string) => `'${Str.replaceAll("'", String.raw`'\''`)(text)}'`;

const CODEX_NAME = /^[A-Za-z0-9_-]+$/;
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OWN_NAMES = new Set(["collie", "collie_desktop"]);
const NONE: CodexServers = {
  given: [],
  left: [],
  args: [],
  env: {},
  files: {},
};
const WITH_ENV = '. "$0" && exec "$@"';
const headerVariable = (taken: ReadonlySet<string>) =>
  Option.getOrThrow(
    Arr.findFirst(
      Arr.map(Arr.range(0, taken.size), (at) => `COLLIE_CHAT_MCP_HEADER_${at}`),
      (variable) => !taken.has(variable),
    ),
  );

const asCodex: (
  name: string,
  server: UserMcpServer,
  taken: ReadonlySet<string>,
  envDir: string,
) => Result.Result<Pick<CodexServers, "args" | "env" | "files">, string> = (
  name,
  server,
  taken,
  envDir,
) => {
  if ("headersHelper" in server) {
    return Result.fail("its headersHelper runs only in Claude Code");
  }
  const key = (field: string, value: string) => ["-c", `mcp_servers.${name}.${field}=${value}`];
  if (server.type === "sse") {
    return Result.fail("Codex does not speak SSE");
  }
  if (server.type === "http") {
    const none: Record<string, readonly [string, string]> = {};
    const env = Arr.reduce(Rec.toEntries(server.headers ?? {}), none, (held, [header, value]) => ({
      ...held,
      [headerVariable(new Set([...taken, ...Rec.keys(held)]))]: [header, value] as const,
    }));
    return Result.succeed({
      args: [
        ...key("url", toml(server.url)),
        ...(Rec.isEmptyRecord(env)
          ? []
          : key(
              "env_http_headers",
              table(
                Rec.fromEntries(
                  Arr.map(Rec.toEntries(env), ([variable, [header]]) => [header, variable]),
                ),
              ),
            )),
      ],
      env: Rec.map(env, ([, value]) => value),
      files: {},
    });
  }
  const stdio = Option.getOrUndefined(decodeStdio(server));
  if (stdio === undefined) {
    return Result.fail("Codex cannot read its configuration");
  }
  const env = Rec.toEntries(stdio.env ?? {});
  const unsettable = Arr.findFirst(env, ([variable]) => !SHELL_NAME.test(variable));
  if (Option.isSome(unsettable)) {
    return Result.fail(`its env names ${unsettable.value[0]}, which a shell cannot set`);
  }
  if (env.length === 0) {
    return Result.succeed({
      args: [
        ...key("command", toml(stdio.command)),
        ...(stdio.args === undefined ? [] : key("args", tomlList(stdio.args))),
      ],
      env: {},
      files: {},
    });
  }
  const envFile = `${envDir}/${name}.env`;
  return Result.succeed({
    args: [
      ...key("command", toml("/bin/sh")),
      ...key("args", tomlList(["-c", WITH_ENV, envFile, stdio.command, ...(stdio.args ?? [])])),
    ],
    env: {},
    files: {
      [envFile]: Arr.join(
        Arr.map(env, ([variable, value]) => `export ${variable}=${shellQuoted(value)}\n`),
        "",
      ),
    },
  });
};

const ownVariables = (own: CodexOwnServers) =>
  Arr.flatMap(Rec.values(own), (server) => [
    ...(server.bearer_token_env_var === undefined ? [] : [server.bearer_token_env_var]),
    ...Rec.values(server.env_http_headers ?? {}),
    ...Arr.map(server.env_vars ?? [], (variable) =>
      Str.isString(variable) ? variable : variable.name,
    ),
  ]);

// WARNING: a server Codex's own config names keeps its own entry; Desktop's would override it key by key.
export const codexServers = (servers: UserMcpServers, own: CodexOwnServers, at: CodexServersAt) =>
  Arr.reduce(Rec.toEntries(servers), NONE, (so, [name, server]) => {
    const leave = (why: string) => ({
      ...so,
      left: [...so.left, { name, why }],
    });
    if (OWN_NAMES.has(name)) {
      return leave("the name of Collie's own server");
    }
    if (!CODEX_NAME.test(name)) {
      return leave("Codex takes only letters, digits, _ and - in a server's name");
    }
    if (Rec.has(own, name)) {
      return leave(`Codex has its own ${name}`);
    }
    const sameUrl =
      server.type === "http"
        ? Arr.findFirst(Rec.toEntries(own), ([, theirs]) => theirs.url === server.url)
        : Option.none();
    if (Option.isSome(sameUrl)) {
      return leave(`Codex has its own ${sameUrl.value[0]} at that URL`);
    }
    const taken = new Set([...Rec.keys(at.inherited), ...ownVariables(own), ...Rec.keys(so.env)]);
    return Result.match(asCodex(name, server, taken, at.envDir), {
      onFailure: leave,
      onSuccess: ({ args, env, files }) => ({
        ...so,
        given: [...so.given, name],
        args: [...so.args, ...args],
        env: { ...so.env, ...env },
        files: { ...so.files, ...files },
      }),
    });
  });

export const codexConnections = ({ given, left }: CodexServers) =>
  Arr.join(
    [
      `Of the MCP servers the human added to Claude Code, this chat has ${
        given.length === 0 ? "none" : Arr.join(given, ", ")
      }, beside any in Codex's own config.`,
      ...(left.length === 0
        ? []
        : [
            `Left out: ${Arr.join(
              Arr.map(left, ({ name, why }) => `${name} (${why})`),
              ", ",
            )}.`,
          ]),
      "claude.ai's connectors, such as Slack, reach only this chat's Claude harness: say so when one is asked for rather than claim a tool you do not have.",
    ],
    " ",
  );
