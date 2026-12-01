import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { codexConnections, codexOwnServers, codexServers } from "../desktop/src/bun/codex-servers";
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
  },
});
const own = codexOwnServers(
  '[mcp_servers.tracker]\nurl = "https://other.example/mcp"\n\n[mcp_servers.linear]\nurl = "https://tracker.example/mcp"\nenabled = false\n',
);
const servers = codexServers(userMcpServers(claudeJson), own);

test("Codex is given each of the human's servers it can run, and a server it cannot is left out with why", () => {
  expect(servers.given).toEqual(["linear-server", "docs", "files"]);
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

test("a header's value is in Codex's environment under the name its configuration gives, never in its arguments", () => {
  expect(Arr.join(servers.args, " ")).not.toContain("docs-secret");
  const header = Option.getOrUndefined(
    Arr.findFirst(servers.args, Str.startsWith("mcp_servers.docs.env_http_headers=")),
  );
  const variable = /"Authorization" = "([A-Z_0-9]+)"/.exec(header ?? "")?.[1];
  expect(variable).toBeDefined();
  expect(servers.env[variable ?? ""]).toBe("Bearer docs-secret");
});

test("an unreadable Codex config leaves nothing out on its account", () => {
  expect(codexOwnServers("[mcp_servers.tracker\nurl =")).toEqual({});
  expect(codexServers(userMcpServers(claudeJson), {}).given).toContain("tracker");
});

test("the chat is told what Codex was given and what was left out, and none of a server's secrets", () => {
  const told = codexConnections(servers);
  expect(told).toContain(
    "this chat has linear-server, docs, files, beside any in Codex's own config",
  );
  expect(told).toContain("legacy (Codex does not speak SSE)");
  expect(told).toContain("tracker (Codex has its own tracker)");
  expect(told).toContain("claude.ai");
  expect(told).not.toContain("docs-secret");
  expect(told).not.toContain("/srv");
});

test("with nothing configured the chat is told so rather than promised tools", () => {
  const told = codexConnections(codexServers({}, {}));
  expect(told).toContain("this chat has none, beside");
  expect(told).not.toContain("Left out");
});
