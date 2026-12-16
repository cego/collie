import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Config, ConfigProvider, Effect, FileSystem, Schedule } from "effect";
import type { Path } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { hostname } from "node:os";
import { flockBatch, flockNewsText, worthSpeaking } from "../desktop/src/bun/flock-tools";
import { probeGithub } from "../src/connection-probes";
import { clearConnectionProbeCache } from "../src/connections";
import { foundationLayer } from "../src/engine";
import { readEnv } from "../src/env";
import {
  forgeCliNewsKey,
  harnessLoginNewsKey,
  recordForgeCliNews,
  recordHarnessLoginNews,
} from "../src/environment-news";
import { Herdr } from "../src/herdr";
import { connect, serve } from "../src/host";
import { stringifyJson } from "../src/json";
import { shell } from "../src/mr";
import { newsPath, pending, read, retired } from "../src/news";
import { Host } from "../src/sdk";
import { machineHerd } from "../src/steering";
import { askClaude, makeUsage } from "../src/usage";
import { FakeBin } from "./support/bin";
import { runEffect, suiteEnv } from "./support/effect";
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

test("a broken or timed-out forge probe when the CLI is installed raises no false not-logged-in News", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.scoped();
      const home = rig.pluginEnv().home;
      const bin = `${home}/gh-bin`;
      const emptyBin = `${home}/empty-bin`;
      yield* fs.makeDirectory(bin);
      yield* fs.makeDirectory(emptyBin);
      const gh = `${bin}/gh`;
      yield* fs.writeFileString(gh, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(gh, 0o755);
      const file = yield* newsPath(rig.stateDir, "herd-env");
      const machine = "vm-mk";

      yield* recordForgeCliNews(
        file,
        machine,
        "github",
        {
          state: "broken",
          detail: "github did not answer within 6s",
          fix: "gh auth login --hostname github.com --web",
        },
        bin,
      );
      expect(pending(yield* read(file)).items).toEqual([]);

      yield* recordForgeCliNews(
        file,
        machine,
        "github",
        {
          state: "broken",
          detail: "github did not answer within 6s",
          fix: "gh auth login --hostname github.com --web",
        },
        emptyBin,
      );
      const missingItems = pending(yield* read(file)).items;
      expect(missingItems).toHaveLength(1);
      expect(missingItems[0]?.text).toContain("gh is missing from PATH");
    }).pipe(Effect.scoped),
  ));

test("host.connection writes environment News when gh is not logged in and supersedes it once logged in", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.scoped();
      const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/bin`), (b) => b.restore());
      const stateFile = `${rig.root}/gh-logged-in`;
      const gh = `${bin.dir}/gh`;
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
      clearConnectionProbeCache();
      const env = rig.pluginEnv({ PATH: yield* Config.String("PATH") });
      const layer = foundationLayer({
        dir: rig.stateDir,
        userDir: rig.userDir,
        placing: { herdr: new Herdr(env), env },
      });

      const first = yield* Effect.gen(function* () {
        const host = yield* Host;
        return yield* host.connection("github");
      }).pipe(Effect.provide(layer));
      expect(first.state).toBe("absent");

      const file = yield* newsPath(rig.stateDir, yield* machineHerd(env));
      const key = forgeCliNewsKey(hostname(), "github");
      const firstItems = pending(yield* read(file)).items;
      expect(Arr.findFirst(firstItems, (item) => item.key === key)._tag).toBe("Some");

      yield* fs.writeFileString(stateFile, "yes");
      clearConnectionProbeCache();
      const second = yield* Effect.gen(function* () {
        const host = yield* Host;
        return yield* host.connection("github");
      }).pipe(Effect.provide(layer));
      expect(second.state).toBe("ok");

      const after = yield* read(file);
      expect(Arr.findFirst(pending(after).items, (item) => item.key === key)._tag).toBe("None");
      expect(retired(after).has(key)).toBe(true);
    }).pipe(Effect.scoped),
  ));

test("host connections RPC writes environment News when gh is not logged in", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-env-news-rpc-" });
      const state = `${root}/state`;
      yield* fs.makeDirectory(state);
      const bin = yield* Effect.acquireRelease(FakeBin.make(`${root}/bin`), (b) => b.restore());
      const gh = `${bin.dir}/gh`;
      yield* fs.writeFileString(
        gh,
        `#!/bin/sh
echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2
exit 1
`,
      );
      yield* fs.chmod(gh, 0o755);
      clearConnectionProbeCache();

      const { COLLIE_PROC } = yield* suiteEnv;
      const raw = {
        HOME: root,
        PATH: yield* Config.String("PATH"),
        COLLIE_STATE_DIR: state,
        HC_SOCKET: "/nonexistent/collie-test/hc.sock",
        COLLIE_USER_DIR: `${root}/user`,
        COLLIE_RELEASES: "http://127.0.0.1:9",
        COLLIE_PROC,
      };
      const cwd = process.cwd();
      yield* Effect.addFinalizer(() => Effect.sync(() => process.chdir(cwd)));
      yield* Effect.forkScoped(
        serve(state).pipe(
          Effect.scoped,
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: raw }))),
        ),
      );

      const client = yield* connect(state).pipe(
        Effect.retry(Schedule.spaced("20 millis")),
        Effect.timeout("10 seconds"),
      );
      const readings = yield* client.connections();
      const github = Arr.findFirst(readings, (entry) => entry.id === "github");
      expect(github._tag).toBe("Some");
      if (github._tag === "Some") {
        expect(github.value.reading.state).toBe("absent");
      }

      const env = readEnv(raw);
      const file = yield* newsPath(state, yield* machineHerd(env));
      const key = forgeCliNewsKey(hostname(), "github");
      const items = pending(yield* read(file)).items;
      expect(Arr.findFirst(items, (item) => item.key === key)._tag).toBe("Some");
    }).pipe(Effect.scoped),
  ));
