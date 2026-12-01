import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Result, Schema, flow } from "effect";
import { platformLayer } from "../src/platform";
import {
  codexConnections,
  codexOwnServers,
  codexServers,
  writeCodexServerFiles,
} from "../desktop/src/bun/codex-servers";
import { userMcpServers } from "../desktop/src/bun/session";
import { stringifyJson } from "../src/json";

const claudeJson = stringifyJson({
  mcpServers: {
    "linear-server": { type: "http", url: "https://mcp.linear.app/mcp" },
    docs: {
      type: "http",
      url: "https://docs.example/mcp",
      headers: { Authorization: "Bearer docs-secret" },
    },
    files: { command: "npx", args: ["-y", "files-mcp"], env: { ROOT: "/srv" } },
    collie: { command: "collie", args: ["mcp"] },
    collie_desktop: { type: "http", url: "https://elsewhere.example/mcp" },
    "old.sse": { type: "http", url: "https://dotted.example/mcp" },
    legacy: { type: "sse", url: "https://legacy.example/sse" },
    helped: { type: "http", url: "https://helped.example/mcp", headersHelper: "/bin/token" },
    tracker: { type: "http", url: "https://tracker.example/mcp" },
    "tracker-again": { type: "http", url: "https://tracker.example/mcp" },
    "typed-http": { type: "http", url: "https://typed.example/mcp", command: "leftover" },
    "typed-stdio": { command: "tool", url: "https://tracker.example/mcp" },
    dashed: { command: "tool", env: { "NOT-A-NAME": "x" } },
  },
});
const own = codexOwnServers(
  '[mcp_servers.tracker]\nurl = "https://other.example/mcp"\nbearer_token_env_var = "COLLIE_CHAT_MCP_HEADER_1"\n\n[mcp_servers.linear]\nurl = "https://tracker.example/mcp"\nenabled = false\n',
);
const at = {
  envDir: "/state/codex-mcp-env",
  inherited: { COLLIE_CHAT_MCP_HEADER_0: "Bearer someone else's", PATH: "/bin" },
};
const servers = codexServers(userMcpServers(claudeJson), own, at);
const decodeValue = flow(
  Schema.decodeUnknownResult(Schema.Struct({ v: Schema.Json })),
  Result.getOrThrow,
);
const overrides = (args: ReadonlyArray<string>) =>
  new Map(
    Arr.flatMap(args, (arg) => {
      const [key, ...value] = Str.split(arg, "=");
      return Str.startsWith("mcp_servers.")(key)
        ? [[key, decodeValue(Bun.TOML.parse(`v = ${Arr.join(value, "=")}`)).v] as const]
        : [];
    }),
  );

test("Codex is given each of the human's servers it can run, and a server it cannot is left out with why", () => {
  expect(servers.given).toEqual(["linear-server", "docs", "files", "typed-http", "typed-stdio"]);
  expect(servers.left).toEqual([
    { name: "collie", why: "the name of Collie's own server" },
    { name: "collie_desktop", why: "the name of Collie's own server" },
    { name: "old.sse", why: "Codex takes only letters, digits, _ and - in a server's name" },
    { name: "legacy", why: "Codex does not speak SSE" },
    { name: "helped", why: "its headersHelper runs only in Claude Code" },
    { name: "tracker", why: "Codex has its own tracker" },
    { name: "tracker-again", why: "Codex has its own linear at that URL" },
    { name: "dashed", why: "its env names NOT-A-NAME, which a shell cannot set" },
  ]);
});

test("a server is translated by its declared transport, whatever other fields it carries", () => {
  const given = overrides(servers.args);
  expect(given.get("mcp_servers.typed-http.url")).toBe("https://typed.example/mcp");
  expect(given.has("mcp_servers.typed-http.command")).toBe(false);
  expect(given.get("mcp_servers.typed-stdio.command")).toBe("tool");
  expect(given.has("mcp_servers.typed-stdio.url")).toBe(false);
});

test("a header's value is in Codex's environment under a name nothing else uses, never in its arguments", () => {
  expect(Arr.join(servers.args, " ")).not.toContain("docs-secret");
  const header = Option.getOrUndefined(
    Arr.findFirst(servers.args, Str.startsWith("mcp_servers.docs.env_http_headers=")),
  );
  const variable = /"Authorization" = "([A-Z_0-9]+)"/.exec(header ?? "")?.[1] ?? "";
  expect(["", "COLLIE_CHAT_MCP_HEADER_0", "COLLIE_CHAT_MCP_HEADER_1"]).not.toContain(variable);
  expect(servers.env[variable]).toBe("Bearer docs-secret");
});

test("a stdio server's env and arguments reach it as given, its env through a file and never Codex's arguments or environment", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const envDir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-mcp-env-" });
      const secret = "it's $HOME secret";
      const probe = codexServers(
        {
          probe: {
            command: "sh",
            args: ["-c", 'printf "%s|%s" "$TOKEN" "$1"', "probe", "del\u007fete"],
            env: { TOKEN: secret },
          },
        },
        {},
        { envDir, inherited: {} },
      );
      expect(Arr.join(probe.args, " ")).not.toContain("secret");
      expect(probe.env).toEqual({});
      yield* writeCodexServerFiles(envDir, probe.files);
      const given = overrides(probe.args);
      const command = yield* Schema.decodeUnknownEffect(Schema.String)(
        given.get("mcp_servers.probe.command"),
      );
      const args = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(
        given.get("mcp_servers.probe.args"),
      );
      const ran = Bun.spawnSync([command, ...args], { env: { PATH: Bun.env.PATH ?? "" } });
      expect(ran.stdout.toString()).toBe(`${secret}|del\u007fete`);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("an unreadable Codex config leaves nothing out on its account", () => {
  expect(codexOwnServers("[mcp_servers.tracker\nurl =")).toEqual({});
  expect(codexServers(userMcpServers(claudeJson), {}, at).given).toContain("tracker");
});

test("the chat is told what Codex was given and what was left out, and none of a server's secrets", () => {
  const told = codexConnections(servers);
  expect(told).toContain(
    "this chat has linear-server, docs, files, typed-http, typed-stdio, beside any in Codex's own config",
  );
  expect(told).toContain("legacy (Codex does not speak SSE)");
  expect(told).toContain("tracker (Codex has its own tracker)");
  expect(told).toContain("claude.ai");
  expect(told).not.toContain("docs-secret");
  expect(told).not.toContain("/srv");
});

test("with nothing configured the chat is told so rather than promised tools", () => {
  const told = codexConnections(codexServers({}, {}, at));
  expect(told).toContain("this chat has none, beside");
  expect(told).not.toContain("Left out");
});
