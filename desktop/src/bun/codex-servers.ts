import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { homedir } from "node:os";
import { Option, Result, Schema, flow } from "effect";
import { childEnv } from "./login-env";
import type { UserMcpServer, UserMcpServers } from "./session";

export type CodexOwnServers = Readonly<Record<string, { readonly url?: string }>>;

export interface CodexServers {
  readonly given: ReadonlyArray<string>;
  readonly left: ReadonlyArray<{ readonly name: string; readonly why: string }>;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

const decodeOwn = Schema.decodeUnknownOption(
  Schema.Struct({
    mcp_servers: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Struct({ url: Schema.optionalKey(Schema.String) })),
    ),
  }),
);

export const codexOwnServers: (configToml: string) => CodexOwnServers = (configToml) =>
  Option.match(
    Result.getSuccess(Result.try(() => Bun.TOML.parse(configToml))).pipe(Option.flatMap(decodeOwn)),
    { onNone: () => ({}), onSome: (config) => config.mcp_servers ?? {} },
  );

export const readCodexOwnServers = () =>
  Bun.file(`${childEnv().CODEX_HOME ?? `${homedir()}/.codex`}/config.toml`)
    .text()
    .then(codexOwnServers, () => ({}));

const Strings = Schema.Record(Schema.String, Schema.String);
const decodeStdio = Schema.decodeUnknownOption(
  Schema.Struct({
    command: Schema.String,
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Strings),
  }),
);
const decodeHttp = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("http"),
    url: Schema.String,
    headers: Schema.optionalKey(Strings),
  }),
);
const toml = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Json)), Result.getOrThrow);
const table = (entries: Readonly<Record<string, string>>) =>
  `{${Arr.join(
    Arr.map(Rec.toEntries(entries), ([key, value]) => `${toml(key)} = ${toml(value)}`),
    ", ",
  )}}`;

const CODEX_NAME = /^[A-Za-z0-9_-]+$/;
const OWN_NAMES = new Set(["collie", "collie_desktop"]);
const NONE: CodexServers = { given: [], left: [], args: [], env: {} };

const asCodex: (
  name: string,
  server: UserMcpServer,
  so: CodexServers,
) => Result.Result<Pick<CodexServers, "args" | "env">, string> = (name, server, so) => {
  if ("headersHelper" in server) {
    return Result.fail("its headersHelper runs only in Claude Code");
  }
  if (server.type === "sse") {
    return Result.fail("Codex does not speak SSE");
  }
  const key = (field: string, value: string) => ["-c", `mcp_servers.${name}.${field}=${value}`];
  const stdio = Option.getOrUndefined(decodeStdio(server));
  if (stdio !== undefined) {
    return Result.succeed({
      args: [
        ...key("command", toml(stdio.command)),
        ...(stdio.args === undefined ? [] : key("args", toml(stdio.args))),
        ...(stdio.env === undefined ? [] : key("env", table(stdio.env))),
      ],
      env: {},
    });
  }
  return Option.match(decodeHttp(server), {
    onNone: () => Result.fail("Codex cannot read its configuration"),
    onSome: ({ url, headers = {} }) => {
      const variables = Arr.map(
        Rec.toEntries(headers),
        ([header, value], at) =>
          [header, `COLLIE_CHAT_MCP_HEADER_${Rec.size(so.env) + at}`, value] as const,
      );
      return Result.succeed({
        args: [
          ...key("url", toml(url)),
          ...(variables.length === 0
            ? []
            : key(
                "env_http_headers",
                table(
                  Rec.fromEntries(Arr.map(variables, ([header, variable]) => [header, variable])),
                ),
              )),
        ],
        env: Rec.fromEntries(Arr.map(variables, ([, variable, value]) => [variable, value])),
      });
    },
  });
};

// WARNING: a server Codex's own config names keeps its own entry; Desktop's would override it key by key.
export const codexServers = (servers: UserMcpServers, own: CodexOwnServers) =>
  Arr.reduce(Rec.toEntries(servers), NONE, (so, [name, server]) => {
    const leave = (why: string) => ({ ...so, left: [...so.left, { name, why }] });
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
      "url" in server
        ? Arr.findFirst(Rec.toEntries(own), ([, theirs]) => theirs.url === server.url)
        : Option.none();
    if (Option.isSome(sameUrl)) {
      return leave(`Codex has its own ${sameUrl.value[0]} at that URL`);
    }
    return Result.match(asCodex(name, server, so), {
      onFailure: leave,
      onSuccess: ({ args, env }) => ({
        ...so,
        given: [...so.given, name],
        args: [...so.args, ...args],
        env: { ...so.env, ...env },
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
