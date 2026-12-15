import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { stringifyJson } from "../src/json";
import { claudeTurnLogin } from "../tools/flock-chat-live";
import { runEffect } from "./support/effect";

const login = (expiresAt: number) => ({
  credentials: Effect.succeed(
    stringifyJson({
      claudeAiOauth: { accessToken: "current", refreshToken: "never-copy", expiresAt },
    }),
  ),
  claudeJson: Effect.succeed(null),
});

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
