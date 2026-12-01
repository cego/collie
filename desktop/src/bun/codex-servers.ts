import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { homedir } from "node:os";
import { Option, Result, Schema } from "effect";
import { childEnv } from "./login-env";
import type { UserMcpServer, UserMcpServers } from "./session";

const OwnServer = Schema.Struct({
  url: Schema.optionalKey(Schema.String),
  bearer_token_env_var: Schema.optionalKey(Schema.String),
  env_http_headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  env_vars: Schema.optionalKey(
    Schema.Array(Schema.Union([Schema.String, Schema.Struct({ name: Schema.String })])),
  ),
});
export type CodexOwnServers = Readonly<Record<string, typeof OwnServer.Type>>;
type CodexServer = Readonly<
  Record<string, string | ReadonlyArray<string> | Readonly<Record<string, string>>>
>;

export interface CodexServers {
  readonly given: ReadonlyArray<string>;
  readonly left: ReadonlyArray<{ readonly name: string; readonly why: string }>;
  readonly config: { readonly mcp_servers: Readonly<Record<string, CodexServer>> };
  readonly env: Readonly<Record<string, string>>;
}

const decodeStdio = Schema.decodeUnknownOption(
  Schema.Struct({
    command: Schema.String,
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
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
  const env = childEnv();
  const given = env.CODEX_HOME ?? "";
  const home = Str.isNonEmpty(given) ? given : `${env.HOME ?? homedir()}/.codex`;
  return Bun.file(`${Str.startsWith("/")(home) ? home : `${dir}/${home}`}/config.toml`)
    .text()
    .then(codexOwnServers, () => ({}));
};

const CODEX_NAME = /^[A-Za-z0-9_-]+$/;
const OWN_NAMES = new Set(["collie", "collie_desktop"]);
const NONE: CodexServers = { given: [], left: [], config: { mcp_servers: {} }, env: {} };

const ownVariables = (own: CodexOwnServers) =>
  Arr.flatMap(Rec.values(own), (server) => [
    ...(server.bearer_token_env_var === undefined ? [] : [server.bearer_token_env_var]),
    ...Rec.values(server.env_http_headers ?? {}),
    ...Arr.map(server.env_vars ?? [], (variable) =>
      Str.isString(variable) ? variable : variable.name,
    ),
  ]);

const freeVariables = (taken: ReadonlySet<string>, count: number) =>
  Arr.take(
    Arr.filter(
      Arr.map(Arr.range(0, taken.size + count), (at) => `COLLIE_CHAT_MCP_TOKEN_${at}`),
      (variable) => !taken.has(variable),
    ),
    count,
  );

const asCodex: (
  server: UserMcpServer,
  taken: ReadonlySet<string>,
) => Result.Result<
  { readonly codex: CodexServer; readonly env: Record<string, string> },
  string
> = (server, taken) => {
  if ("headersHelper" in server) {
    return Result.fail("its headersHelper runs only in Claude Code");
  }
  if (server.type === "sse") {
    return Result.fail("Codex does not speak SSE");
  }
  if (server.type === "http") {
    const given = Rec.toEntries(server.headers ?? {});
    const headers = Arr.zipWith(
      given,
      freeVariables(taken, given.length),
      ([header, value], variable) => ({ header, value, variable }),
    );
    const http: CodexServer =
      headers.length === 0
        ? { url: server.url }
        : {
            url: server.url,
            env_http_headers: Rec.fromEntries(Arr.map(headers, (h) => [h.header, h.variable])),
          };
    return Result.succeed({
      codex: http,
      env: Rec.fromEntries(Arr.map(headers, (h) => [h.variable, h.value])),
    });
  }
  return Option.match(decodeStdio(server), {
    onNone: () => Result.fail("Codex cannot read its configuration"),
    onSome: (stdio) => Result.succeed({ codex: stdio, env: {} }),
  });
};

// WARNING: a server Codex's own config names keeps its own entry; Desktop's would override it key by key.
export const codexServers = (
  servers: UserMcpServers,
  own: CodexOwnServers,
  inherited: ReadonlyArray<string>,
) =>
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
    const taken = new Set([...inherited, ...ownVariables(own), ...Rec.keys(so.env)]);
    return Result.match(asCodex(server, taken), {
      onFailure: leave,
      onSuccess: ({ codex, env }) => ({
        ...so,
        given: [...so.given, name],
        config: { mcp_servers: { ...so.config.mcp_servers, [name]: codex } },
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
      "When a server's tools are missing, tell the human what Desktop's note reported about it, such as the sign-in link to open or why it could not connect, rather than start a Run to do what the tool would.",
    ],
    " ",
  );
