import { expect, test } from "bun:test";
import { ConfigProvider, Effect, FileSystem, Schema } from "effect";
import { parseJson, stringifyJson } from "../src/json";
import { claudeTurnLogin, turnLogin } from "../tools/flock-chat-live";
import { runEffect } from "./support/effect";

const login = (expiresAt: number) => ({
  credentials: Effect.succeed(
    stringifyJson({
      claudeAiOauth: { accessToken: "current", refreshToken: "never-copy", expiresAt },
    }),
  ),
  claudeJson: Effect.succeed(null),
});

const homes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped();
  const operator = yield* fs.makeTempDirectoryScoped();
  const prepare = (harness: string) =>
    turnLogin(harness, home).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: operator, PATH: operator })),
      ),
    );
  return { fs, home, operator, prepare };
});

const codex = {
  auth_mode: "chatgpt",
  tokens: {
    access_token: "current",
    id_token: "identity",
    account_id: "workspace",
    refresh_token: "never-copy",
  },
  last_refresh: "2026-12-15T10:00:00Z",
};

test("the Codex turn gets the current account without its refresh grant", () =>
  runEffect(
    Effect.gen(function* () {
      const { fs, home, operator, prepare } = yield* homes;
      const source = `${operator}/.codex/auth.json`;
      yield* fs.makeDirectory(`${operator}/.codex`);
      yield* fs.writeFileString(source, stringifyJson(codex));
      expect(yield* prepare("codex")).toEqual({});
      const saved = yield* fs.readFileString(`${home}/.codex/auth.json`);
      expect(parseJson(Schema.Json, saved)).toMatchObject({
        auth_mode: "chatgptAuthTokens",
        tokens: { account_id: "workspace", access_token: "current", refresh_token: "" },
      });
      expect(saved).not.toContain("never-copy");
      expect(yield* fs.readFileString(source)).toBe(stringifyJson(codex));
    }),
  ));

test("Codex can start from the configured OS keyring with no auth file", () =>
  runEffect(
    Effect.gen(function* () {
      const { fs, home, operator, prepare } = yield* homes;
      yield* fs.makeDirectory(`${operator}/.codex`);
      yield* fs.writeFileString(
        `${operator}/.codex/config.toml`,
        'cli_auth_credentials_store = "keyring"',
      );
      const tool = process.platform === "darwin" ? "security" : "secret-tool";
      yield* fs.writeFileString(
        `${operator}/${tool}`,
        `#!/bin/sh
case "$*" in
  "lookup service Codex Auth username cli|"????????????????|"find-generic-password -s Codex Auth -a cli|"????????????????" -w")
    printf '%s' '${stringifyJson(codex)}' ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 },
      );
      expect(yield* prepare("codex")).toEqual({});
      const saved = yield* fs.readFileString(`${home}/.codex/auth.json`);
      expect(parseJson(Schema.Json, saved)).toMatchObject({
        tokens: { access_token: "current", refresh_token: "" },
      });
      expect(yield* fs.exists(`${operator}/.codex/auth.json`)).toBe(false);
    }),
  ));

test("Pi keeps usable providers without expired logins or refresh grants", () =>
  runEffect(
    Effect.gen(function* () {
      const { fs, home, operator, prepare } = yield* homes;
      const source = `${operator}/.pi/agent/auth.json`;
      const oauth = { type: "oauth", access: "current", expires: Number.MAX_SAFE_INTEGER };
      const api = { type: "api_key", key: "static" };
      const original = stringifyJson({
        openai: { ...oauth, refresh: "never-copy", accountId: "workspace" },
        anthropic: { ...oauth, refresh: "expired", expires: 0 },
        other: api,
      });
      yield* fs.makeDirectory(`${operator}/.pi/agent`, { recursive: true });
      yield* fs.writeFileString(source, original);
      expect(yield* prepare("pi")).toEqual({});
      const saved = yield* fs.readFileString(`${home}/.pi/agent/auth.json`);
      expect(parseJson(Schema.Json, saved)).toEqual({
        openai: { ...oauth, refresh: "", accountId: "workspace" },
        other: api,
      });
      expect(yield* fs.readFileString(source)).toBe(original);
    }),
  ));

test("the live turn leaves an expired Claude login alone", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      expect(yield* claudeTurnLogin(login(0), home)).toBe("Claude Code login expired");
      expect(yield* fs.readDirectory(home)).toEqual([]);
    }),
  ));

test("a Claude login without a file gives the isolated turn only an access token", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const env = yield* claudeTurnLogin(login(Number.MAX_SAFE_INTEGER), home);
      expect(yield* fs.readDirectory(home)).toEqual([]);
      expect(env).toEqual({
        CLAUDE_CONFIG_DIR: `${home}/claude-config`,
        CLAUDE_CODE_OAUTH_TOKEN: "current",
      });
    }),
  ));
