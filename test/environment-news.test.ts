import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import type { Path } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { flockBatch, flockNewsText, worthSpeaking } from "../desktop/src/bun/flock-tools";
import { probeGithub } from "../src/connection-probes";
import {
  forgeCliNewsKey,
  harnessLoginNewsKey,
  recordForgeCliNews,
  recordHarnessLoginNews,
} from "../src/environment-news";
import { stringifyJson } from "../src/json";
import { shell } from "../src/mr";
import { newsPath, pending, read, retired } from "../src/news";
import { askClaude, makeUsage } from "../src/usage";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";

const expiredCredentials = stringifyJson({
  claudeAiOauth: {
    accessToken: "expired-token",
    expiresAt: 1,
    subscriptionType: "max",
  },
});

const validCredentials = stringifyJson({
  claudeAiOauth: {
    accessToken: "live-token",
    expiresAt: 4_102_444_800_000,
    subscriptionType: "max",
  },
});

const okClaudeHttp = HttpClient.make((request) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(
        stringifyJson({
          five_hour: { utilization: 12, resets_at: "2026-12-17T00:00:00Z" },
          seven_day: { utilization: 25, resets_at: "2026-12-23T00:00:00Z" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ),
  ),
);

test("an expired Claude login writes one consequential ownerless News item reaching Flock chat, deduplicates, and supersedes when working", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-env-news-" });
      const herd = "herd-env";
      const file = yield* newsPath(stateDir, herd);
      const machine = "vm-mk";
      let credentials = expiredCredentials;

      const claude = askClaude({
        credentials: Effect.sync(() => credentials),
        claudeJson: Effect.succeed(null),
      }).pipe(Effect.provideService(HttpClient.HttpClient, okClaudeHttp));

      const usage = yield* makeUsage(
        {
          claude,
          chatgpt: Effect.succeed({
            reading: {
              subscription: "chatgpt",
              account: null,
              accountLabel: null,
              plan: null,
              windows: [],
              at: "2026-12-16T00:00:00Z",
              source: "codex-app-server",
              problem: "Codex is not installed on this Machine",
            },
            called: false,
          }),
          statusLine: Effect.succeed(null),
        },
        (readings) =>
          recordHarnessLoginNews(file, machine, readings).pipe(
            Effect.provideContext(services),
            Effect.orDie,
          ),
      );

      yield* usage.readings;

      const pendingFirst = pending(yield* read(file));
      expect(pendingFirst.items).toHaveLength(1);
      const item = pendingFirst.items[0]!;
      expect(item.key).toBe(harnessLoginNewsKey(machine, "claude"));
      expect(item.run).toBe("");
      expect(item.significance).toBe("consequential");
      expect(item.text).toContain(machine);
      expect(item.text).toContain("Claude");
      expect(item.text).toContain("claude auth login");

      const batch = flockBatch([{ machine, herd, items: pendingFirst.items }]);
      const spoken = worthSpeaking(batch, new Set());
      expect(spoken?.items).toHaveLength(1);
      expect(flockNewsText(batch)).toContain(machine);
      expect(flockNewsText(batch)).toContain("claude auth login");

      yield* usage.readings;
      const linesAfterSecond = yield* read(file);
      expect(Arr.filter(linesAfterSecond, (line) => line.kind === "item")).toHaveLength(1);
      expect(pending(linesAfterSecond).items).toHaveLength(1);

      credentials = validCredentials;
      yield* usage.readings;
      const linesAfterThird = yield* read(file);
      expect(pending(linesAfterThird).items).toEqual([]);
      expect(retired(linesAfterThird).has(harnessLoginNewsKey(machine, "claude"))).toBe(true);
    }).pipe(Effect.scoped),
  ));

test("a forge CLI that reports it is not logged in writes one consequential News item, deduplicates, and supersedes on a successful read", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.scoped();
      const home = rig.pluginEnv().home;
      const bin = `${home}/bin`;
      const gh = `${bin}/gh`;
      const stateFile = `${home}/gh-logged-in`;
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(
        gh,
        `#!/bin/sh
if [ -f "${stateFile}" ]; then
  echo "Logged in to github.com account mk"
  exit 0
fi
echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2
exit 1
`,
      );
      yield* fs.chmod(gh, 0o755);
      const herd = "herd-env";
      const file = yield* newsPath(rig.stateDir, herd);
      const machine = "vm-mk";
      const env = rig.pluginEnv({ PATH: bin });
      const runWithPath: typeof shell = (cmd, args, cwd) => shell(cmd, args, cwd, { PATH: bin });

      const first = yield* probeGithub(env, runWithPath);
      yield* recordForgeCliNews(file, machine, "github", first, bin);

      const pendingFirst = pending(yield* read(file));
      expect(pendingFirst.items).toHaveLength(1);
      const item = pendingFirst.items[0]!;
      expect(item.key).toBe(forgeCliNewsKey(machine, "github"));
      expect(item.run).toBe("");
      expect(item.significance).toBe("consequential");
      expect(item.text).toContain(machine);
      expect(item.text).toContain("GitHub");
      expect(item.text).toContain("gh auth login");

      const batch = flockBatch([{ machine, herd, items: pendingFirst.items }]);
      expect(worthSpeaking(batch, new Set())?.items).toHaveLength(1);
      expect(flockNewsText(batch)).toContain("gh auth login");

      const second = yield* probeGithub(env, runWithPath);
      yield* recordForgeCliNews(file, machine, "github", second, bin);
      const linesAfterSecond = yield* read(file);
      expect(Arr.filter(linesAfterSecond, (line) => line.kind === "item")).toHaveLength(1);

      yield* fs.writeFileString(stateFile, "yes");
      const third = yield* probeGithub(env, runWithPath);
      expect(third.state).toBe("ok");
      yield* recordForgeCliNews(file, machine, "github", third, bin);
      const linesAfterThird = yield* read(file);
      expect(pending(linesAfterThird).items).toEqual([]);
      expect(retired(linesAfterThird).has(forgeCliNewsKey(machine, "github"))).toBe(true);
    }).pipe(Effect.scoped),
  ));

test("a forge CLI missing from PATH writes a consequential News item saying the CLI is missing", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.scoped();
      const emptyBin = `${rig.pluginEnv().home}/empty-bin`;
      yield* fs.makeDirectory(emptyBin);
      const herd = "herd-env";
      const file = yield* newsPath(rig.stateDir, herd);
      const machine = "vm-mk";
      const env = rig.pluginEnv({ PATH: emptyBin });
      const runWithEmptyPath: typeof shell = (cmd, args, cwd) =>
        shell(cmd, args, cwd, { PATH: emptyBin });

      const reading = yield* probeGithub(env, runWithEmptyPath);
      yield* recordForgeCliNews(file, machine, "github", reading, emptyBin);

      const items = pending(yield* read(file)).items;
      expect(items).toHaveLength(1);
      const item = items[0]!;
      expect(item.key).toBe(forgeCliNewsKey(machine, "github"));
      expect(item.run).toBe("");
      expect(item.significance).toBe("consequential");
      expect(item.text).toContain(machine);
      expect(item.text).toContain("GitHub");
      expect(item.text).toContain("missing");
      expect(item.text).toContain("install gh");
    }).pipe(Effect.scoped),
  ));

test("a transient rate limit raises no harness-login News, and a forge transitioning from missing to logged-out replaces its News text", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.scoped();
      const home = rig.pluginEnv().home;
      const bin = `${home}/glab-bin`;
      yield* fs.makeDirectory(bin);
      const file = yield* newsPath(rig.stateDir, "herd-env");
      const machine = "vm-mk";

      yield* recordHarnessLoginNews(file, machine, [
        {
          subscription: "claude",
          account: null,
          accountLabel: null,
          plan: null,
          windows: [],
          at: "2026-12-16T00:00:00Z",
          source: "claude-usage",
          problem: "Claude's usage endpoint is refusing calls for now; the last reading stands",
        },
      ]);
      expect(pending(yield* read(file)).items).toEqual([]);

      yield* recordForgeCliNews(
        file,
        machine,
        "gitlab",
        { state: "absent", detail: "no GitLab login for gitlab.com", fix: "glab auth login" },
        bin,
      );
      expect(pending(yield* read(file)).items[0]?.text).toContain("glab is missing");

      const glab = `${bin}/glab`;
      yield* fs.writeFileString(glab, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(glab, 0o755);
      yield* recordForgeCliNews(
        file,
        machine,
        "gitlab",
        { state: "absent", detail: "no GitLab login for gitlab.com", fix: "glab auth login" },
        bin,
      );
      const items = pending(yield* read(file)).items;
      expect(items).toHaveLength(1);
      expect(items[0]?.key).toBe(forgeCliNewsKey(machine, "gitlab"));
      expect(items[0]?.text).toContain("glab is not logged in");
      expect(items[0]?.text).toContain("glab auth login");
    }).pipe(Effect.scoped),
  ));
