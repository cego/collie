import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { platformLayer } from "../src/platform";
import {
  codexConnections,
  codexOwnServers,
  codexServers,
  readCodexOwnServers,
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
  '[mcp_servers.tracker]\nurl = "https://other.example/mcp"\nbearer_token_env_var = "COLLIE_CHAT_MCP_TOKEN_1"\n\n[mcp_servers.linear]\nurl = "https://tracker.example/mcp"\nenabled = false\nenv_http_headers = { X-Key = "COLLIE_CHAT_MCP_TOKEN_2" }\n\n[mcp_servers.own-stdio]\ncommand = "tool"\nenv_vars = ["COLLIE_CHAT_MCP_TOKEN_3", { name = "COLLIE_CHAT_MCP_TOKEN_4", source = "local" }]\n',
);
const translated = () =>
  codexServers(userMcpServers(claudeJson), own, ["PATH", "COLLIE_CHAT_MCP_TOKEN_0"]);

test("Codex is given each of the human's servers it can run, and a server it cannot is left out with why", () => {
  const servers = translated();
  expect(servers.given).toEqual([
    "linear-server",
    "docs",
    "files",
    "typed-http",
    "typed-stdio",
    "dashed",
  ]);
  expect(servers.left).toEqual([
    { name: "collie", why: "the name of Collie's own server" },
    { name: "collie_desktop", why: "the name of Collie's own server" },
    { name: "old.sse", why: "Codex takes only letters, digits, _ and - in a server's name" },
    { name: "legacy", why: "Codex does not speak SSE" },
    { name: "helped", why: "its headersHelper runs only in Claude Code" },
    { name: "tracker", why: "Codex has its own tracker" },
    { name: "tracker-again", why: "Codex has its own linear at that URL" },
  ]);
});

test("each server reaches Codex's thread by its declared transport, with its headers, args and env as given", () => {
  expect(translated().config).toEqual({
    mcp_servers: {
      "linear-server": { url: "https://mcp.linear.app/mcp" },
      docs: {
        url: "https://docs.example/mcp",
        env_http_headers: { Authorization: "COLLIE_CHAT_MCP_TOKEN_5" },
      },
      files: { command: "npx", args: ["-y", "files-mcp"], env: { ROOT: "/srv" } },
      "typed-http": { url: "https://typed.example/mcp" },
      "typed-stdio": { command: "tool" },
      dashed: { command: "tool", env: { "NOT-A-NAME": "x" } },
    },
  });
});

test("a header's value is set in Codex's environment under a variable neither Codex's environment nor its own servers use", () => {
  expect(translated().env).toEqual({ COLLIE_CHAT_MCP_TOKEN_5: "Bearer docs-secret" });
});

const withCodexHome = (home: string, body: (dir: string) => Promise<void>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-home-" });
      yield* fs.makeDirectory(`${dir}/user/.codex`, { recursive: true });
      yield* fs.writeFileString(
        `${dir}/user/.codex/config.toml`,
        '[mcp_servers.users]\nurl = "u"\n',
      );
      yield* fs.writeFileString(`${dir}/config.toml`, '[mcp_servers.chats]\nurl = "c"\n');
      const before = { CODEX_HOME: Bun.env.CODEX_HOME, HOME: Bun.env.HOME };
      const put = (key: "CODEX_HOME" | "HOME", value: string | undefined) => {
        if (value === undefined) {
          delete Bun.env[key];
        } else {
          Bun.env[key] = value;
        }
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          put("CODEX_HOME", home);
          put("HOME", `${dir}/user`);
        }),
        () =>
          Effect.sync(() => {
            put("CODEX_HOME", before.CODEX_HOME);
            put("HOME", before.HOME);
          }),
      );
      yield* Effect.promise(() => body(dir));
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  );

test("an empty CODEX_HOME reads Codex's config from ~/.codex, as Codex does", () =>
  withCodexHome("", (dir) =>
    readCodexOwnServers(dir).then((servers) => expect(servers).toEqual({ users: { url: "u" } })),
  ));

test("a relative CODEX_HOME reads Codex's config from the directory Codex runs in", () =>
  withCodexHome(".", (dir) =>
    readCodexOwnServers(dir).then((servers) => expect(servers).toEqual({ chats: { url: "c" } })),
  ));

test("an unreadable Codex config leaves nothing out on its account", () => {
  expect(codexOwnServers("[mcp_servers.tracker\nurl =")).toEqual({});
  expect(codexServers(userMcpServers(claudeJson), {}, []).given).toContain("tracker");
});

test("the chat is told what Codex was given and what was left out, and none of a server's secrets", () => {
  const told = codexConnections(translated());
  expect(told).toContain(
    "this chat has linear-server, docs, files, typed-http, typed-stdio, dashed, beside any in Codex's own config",
  );
  expect(told).toContain("legacy (Codex does not speak SSE)");
  expect(told).toContain("tracker (Codex has its own tracker)");
  expect(told).toContain("claude.ai");
  expect(told).not.toContain("docs-secret");
  expect(told).not.toContain("/srv");
});

test("with nothing configured the chat is told so rather than promised tools", () => {
  const told = codexConnections(codexServers({}, {}, []));
  expect(told).toContain("this chat has none, beside");
  expect(told).not.toContain("Left out");
});
